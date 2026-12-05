"""Read private terminal and supervisor checkpoints, including databases predating FTS/events."""
from contextlib import closing
import json

import agent_terminal as terminal


LIMIT = 20


def supervisor_hits(db, tables, phrase, literal):
    # A legacy database can gain an FTS table on a later write without indexing the older goals.
    if 'supervisor_search' in tables:
        condition = """g.id IN (SELECT rowid FROM supervisor_search WHERE supervisor_search MATCH :phrase)
            OR (NOT EXISTS (SELECT 1 FROM supervisor_search WHERE rowid=g.id)
                AND instr(search_text(g.goal), :literal)>0)"""
    else:
        condition = 'instr(search_text(g.goal), :literal)>0'
    return db.execute('SELECT id,goal,status,created FROM supervisor_goals AS g WHERE ' + condition +
                      ' ORDER BY created DESC,id DESC LIMIT :limit', {'phrase': phrase, 'literal': literal, 'limit': LIMIT})


def search(query):
    try:
        db = terminal.open_history(read_only=True)
    except FileNotFoundError:
        return {'matches': []}
    with closing(db):
        db.create_function('search_text', 1, terminal.search_text, deterministic=True)
        db.execute('BEGIN')
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        literal = terminal.search_text(query)
        hits = []
        if 'supervisor_goals' in tables:
            phrase = '"' + query.replace('"', '""') + '"'
            hits.extend(('supervisor', *r) for r in supervisor_hits(db, tables, phrase, literal))
        if 'missions' in tables:
            rows = db.execute('SELECT id,request,status,created_at FROM missions WHERE instr(search_text(request), ?)>0 '
                              'ORDER BY created_at DESC,id DESC LIMIT ?', (literal, LIMIT))
            hits.extend(('agent_terminal', *r) for r in rows)
        # IDs overlap between the two histories. Order only by recorded times with deterministic ties.
        hits.sort(key=lambda hit: (-hit[4], hit[0], -hit[1]))
        matches = []
        for source, mid, goal, status, created in hits[:LIMIT]:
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
                            'checkpoint': {'last_event_seq': last_seq, 'children': children}})
        return {'matches': matches}
