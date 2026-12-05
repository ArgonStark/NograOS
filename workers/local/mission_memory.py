"""Read private terminal and supervisor checkpoints, including databases predating FTS/events."""
from contextlib import closing
import json
import time

import agent_terminal as terminal


LIMIT = 20


PERSIAN_SEARCH = str.maketrans({"ي": "ی", "ى": "ی", "ك": "ک", "\u200c": " "})


def normalized(text):
    return ' '.join(terminal.search_text(text).translate(PERSIAN_SEARCH).split())


def supervisor_hits(db, tables, scope, task_id, literal):
    shared = '0'
    if 'memory_task_scopes' in tables:
        shared = 'EXISTS (SELECT 1 FROM memory_task_scopes WHERE mission=g.id)'
    scope_filter = {'owner': '1', 'private': f'NOT ({shared})', 'task': 'g.id=:task_id'}[scope]
    # Fence authorization before FTS or text normalization. An older, missing or stale
    # index is never authoritative for the goal returned to the caller.
    literal_allowed = '1'
    fts = ''
    if 'supervisor_search' in tables:
        # Preserve FTS phrase semantics for indexed Latin-script goals; fallback handles
        # old rows and spelling variants unicode61 does not normalize for Persian.
        literal_allowed = """(:persian OR NOT EXISTS (
            SELECT 1 FROM supervisor_search WHERE rowid=c.id AND goal=c.goal))"""
        fts = """WHEN EXISTS (SELECT 1 FROM supervisor_search
                 WHERE rowid=c.id AND supervisor_search MATCH :phrase AND goal=c.goal)
                 THEN 'fts_phrase'"""
    return db.execute(f"""WITH candidates AS MATERIALIZED (
            SELECT g.id,g.goal,g.status,g.created,{shared} AS shared
            FROM supervisor_goals AS g WHERE {scope_filter}
        ), matches AS MATERIALIZED (
            SELECT c.*, CASE WHEN {literal_allowed} AND instr(search_text(c.goal),:literal)>0 THEN 'normalized_literal'
                             {fts} END AS reason FROM candidates AS c
        ) SELECT id,goal,status,created,shared,reason FROM matches WHERE reason IS NOT NULL
          ORDER BY created DESC,id DESC LIMIT :limit""", {
              'task_id': task_id, 'literal': literal, 'persian': any('\u0600' <= ch <= '\u06ff' for ch in literal), 'phrase': '"' + literal.replace('"', '""') + '"', 'limit': LIMIT})


def search(query, scope='owner', task_id=None):
    if scope not in ('owner', 'private', 'task'):
        raise ValueError('Unknown memory scope.')
    if scope == 'task':
        if type(task_id) is not int or not 1 <= task_id < 2**63-1:
            raise ValueError('Task memory requires a mission ID.')
    elif task_id is not None:
        raise ValueError('A mission ID requires task scope.')
    literal = normalized(query)
    if not literal:
        raise ValueError('Enter a nonempty memory query.')
    try:
        db = terminal.open_history(read_only=True)
    except FileNotFoundError:
        if scope == 'task':
            raise ValueError('Task memory is unavailable.') from None
        return {'matches': []}
    with closing(db):
        db.create_function('search_text', 1, normalized, deterministic=True)
        db.execute('BEGIN')
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if scope == 'task' and ('memory_task_scopes' not in tables or not db.execute(
                "SELECT 1 FROM memory_task_scopes AS s JOIN supervisor_goals AS g ON g.id=s.mission "
                "WHERE s.mission=? AND g.status!='cancelled' AND g.deadline>?", (task_id, int(time.time()))).fetchone()):
            raise ValueError('Task memory is unavailable.')
        hits = []
        if 'supervisor_goals' in tables:
            hits.extend(('supervisor', *r) for r in supervisor_hits(db, tables, scope, task_id, literal))
        if scope != 'task' and 'missions' in tables:
            rows = db.execute('SELECT id,request,status,created_at FROM missions WHERE instr(search_text(request), ?)>0 '
                              'ORDER BY created_at DESC,id DESC LIMIT ?', (literal, LIMIT))
            hits.extend(('agent_terminal', *r, False, 'normalized_literal') for r in rows)
        # IDs overlap between the two histories. Order only by recorded times with deterministic ties.
        hits.sort(key=lambda hit: (-hit[4], hit[0], -hit[1]))
        matches = []
        for source, mid, goal, status, created, shared, reason in hits[:LIMIT]:
            last_seq = None
            rows = []
            if source == 'supervisor':
                if 'supervisor_events' in tables:
                    last_seq, = db.execute('SELECT max(seq) FROM supervisor_events WHERE mission=?', (mid,)).fetchone()
                if 'supervisor_agents' in tables:
                    rows = db.execute('SELECT ordinal,tool,state,result FROM supervisor_agents '
                                      'WHERE mission=? ORDER BY ordinal', (mid,))
            elif 'subtasks' in tables:
                rows = db.execute('SELECT position,tool,NULL,reading FROM subtasks WHERE mission_id=? ORDER BY position', (mid,))
            children = [{'position': i, 'tool': tool, 'state': state, 'result': json.loads(result) if result else None}
                        for i, tool, state, result in rows]
            matches.append({'source': source, 'mission_id': mid, 'goal': goal, 'status': status, 'created_at': created,
                            'memory_scope': 'task' if shared else 'private', 'match_reason': reason,
                            'matched_field': 'goal' if source == 'supervisor' else 'request',
                            'checkpoint': {'last_event_seq': last_seq, 'children': children}})
        return {'matches': matches}


def forget(source, mid):
    """Clear one owner-selected checkpoint's content, retaining the ID and policy/audit facts."""
    if source not in ('supervisor', 'agent_terminal') or type(mid) is not int or not 1 <= mid < 2**63-1:
        raise ValueError('Provide a checkpoint source and positive mission ID.')
    try:
        db = terminal.open_history(existing=True)
    except FileNotFoundError:
        raise ValueError('Unknown checkpoint.') from None
    with closing(db), db:
        db.execute('BEGIN IMMEDIATE')
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        table = 'supervisor_goals' if source == 'supervisor' else 'missions'
        row = db.execute(f'SELECT status FROM {table} WHERE id=?', (mid,)).fetchone() if table in tables else None
        if row is None:
            raise ValueError('Unknown checkpoint.')
        if source == 'supervisor':
            if row[0] not in ('completed', 'unsupported', 'cancelled'):
                raise ValueError('Finish or cancel the mission before forgetting it.')
            if 'supervisor_search' in tables:
                db.execute('DELETE FROM supervisor_search WHERE rowid=?', (mid,))
            if 'supervisor_agents' in tables:
                db.execute('UPDATE supervisor_agents SET result=NULL WHERE mission=?', (mid,))
            if 'workspace_fixes' in tables:
                db.execute('DELETE FROM workspace_fixes WHERE mission=?', (mid,))
            if 'memory_task_scopes' in tables:
                db.execute('DELETE FROM memory_task_scopes WHERE mission=?', (mid,))
            db.execute("UPDATE supervisor_goals SET goal='',document=NULL,error='' WHERE id=?", (mid,))
        else:
            # Terminal rows are inserted only when its synchronous execution finishes.
            if 'subtasks' in tables:
                db.execute('UPDATE subtasks SET reading=NULL WHERE mission_id=?', (mid,))
            db.execute("UPDATE missions SET request='',detail='' WHERE id=?", (mid,))
    return {'source': source, 'mission_id': mid, 'status': 'forgotten'}
