"""Owner-requested coding mission: preview, approve, compare two disposable sandbox runs."""
from contextlib import closing
import json
from pathlib import Path
import shutil
import tempfile

import agent_terminal
import supervisor
import workspace_change as edits
import workspace_suggest
import workspace_unittest as runner


def get(db, mid):
    row = db.execute("SELECT g.status,f.report FROM workspace_fixes f JOIN supervisor_goals g ON g.id=f.mission "
                     "WHERE f.mission=?", (mid,)).fetchone()
    if not row:
        raise ValueError('Unknown workspace coding mission.')
    return {'mission_id': mid, 'status': row[0], **json.loads(row[1])}


def create(db, project, filename, goal, lifetime):
    if not isinstance(project, str) or '\x00' in project or Path(project).parent != Path('/tmp') or Path(project).name == '..':
        raise ValueError('Select a direct child directory of /tmp.')
    if not isinstance(filename, str) or not edits.NAME.fullmatch(filename):
        raise ValueError('Choose an existing top-level Python basename.')
    state = supervisor.create(db, goal, lifetime=lifetime, allow_tools=[], workspace=(project, filename))
    return get(db, state['mission_id'])


def checkpoint(db, mid, event, status, report, *, replacement=None):
    """Recheck revocation/deadline and publish the checkpoint and its payload-free event together."""
    with db:
        db.execute('BEGIN IMMEDIATE')
        if not supervisor.active(db, mid):
            return False
        db.execute('UPDATE workspace_fixes SET report=?,replacement=? WHERE mission=?',
                   (json.dumps(report, ensure_ascii=False), replacement, mid))
        db.execute("UPDATE supervisor_goals SET status=?,error=? WHERE id=?", (status, report.get('reason', ''), mid))
        supervisor.record_event(db, mid, event)
        return True


def compare(db, mid, project, filename, proposal, replacement, report):
    # The review binds the selected directory, all eligible filenames and bytes, and exact replacement.
    # Retain this baseline copy so both runs share the same inputs even if the owner edits the original.
    with tempfile.TemporaryDirectory(dir='/tmp', prefix='nogra-baseline-') as tmp:
        baseline = Path(tmp)
        runner.snapshot(project, baseline)
        applied = edits.change(project, filename, proposal['base_sha256'], replacement.encode(),
                               approval=proposal['proposal_sha256'], expected_sources=edits.source_manifest(baseline))
        candidate = Path(applied['workspace'])
        try:
            if not checkpoint(db, mid, 'workspace_snapshot_applied', 'running', report, replacement=replacement):
                return
            report['baseline'] = supervisor.dispatch({'version': 1, 'method': 'workspace.test', 'path': str(baseline)})
            if report['baseline']['outcome'] not in ('passed', 'failed'):
                report['reason'] = 'baseline_' + report['baseline']['outcome']
                checkpoint(db, mid, 'workspace_test_blocked', 'failed', report, replacement=replacement)
                return
            if not checkpoint(db, mid, 'workspace_baseline_tested', 'running', report, replacement=replacement):
                return
            report['candidate'] = supervisor.dispatch({'version': 1, 'method': 'workspace.test', 'path': str(candidate)})
            outcome = report['candidate']['outcome']
            if outcome not in ('passed', 'failed'):
                report['reason'] = 'candidate_' + outcome
                checkpoint(db, mid, 'workspace_test_blocked', 'failed', report, replacement=replacement)
                return
            report['finished'] = True
            if outcome == 'failed':
                report['reason'] = 'candidate_tests_failed'
            checkpoint(db, mid, 'completed' if outcome == 'passed' else 'failed',
                       'completed' if outcome == 'passed' else 'failed', report)
        finally:
            shutil.rmtree(candidate)


def advance(db, mid, approval=None):
    if approval is not None and (not isinstance(approval, str) or not edits.SHA.fullmatch(approval)):
        raise ValueError('Expected the SHA-256 of the reviewed proposal.')
    with supervisor.execution_lock(db, mid):
        result = get(db, mid)
        if approval is not None and approval != result.get('proposal', {}).get('proposal_sha256'):
            raise ValueError('Approval differs from the reviewed proposal.')
        if result.get('finished') or not supervisor.active(db, mid):
            return get(db, mid)
        row = db.execute('SELECT f.project,f.filename,g.goal,f.report,f.replacement FROM workspace_fixes f '
                         'JOIN supervisor_goals g ON g.id=f.mission WHERE f.mission=?', (mid,)).fetchone()
        project, filename, goal, encoded, replacement = row
        report = json.loads(encoded)
        proposal = report.get('proposal')
        if proposal and approval is None:
            return get(db, mid)
        for key in ('baseline', 'candidate', 'reason', 'detail'):
            report.pop(key, None)
        reason = 'snapshot_or_approval_changed'
        try:
            if proposal:
                compare(db, mid, Path(project), filename, proposal, replacement, report)
            else:
                reason = 'workspace_unavailable'
                # Validate eligibility before inspecting the owner-selected directory or invoking the model.
                with tempfile.TemporaryDirectory() as tmp:
                    runner.snapshot(Path(project), Path(tmp))
                    edits.lines((Path(tmp) / filename).read_bytes())
                    sources = edits.source_manifest(Path(tmp))
                report['inspection'] = supervisor.dispatch({'version': 1, 'method': 'workspace.inspect', 'path': project})
                if checkpoint(db, mid, 'workspace_inspected', 'running', report):
                    reason = 'suggestion_unavailable'
                    entry = supervisor.require_tool('workspace.suggest', 'owner')
                    supervisor.check_fields(entry, {'path': project, 'filename': filename, 'goal': goal})
                    suggestion = workspace_suggest.suggest(project, filename, goal, expected_sources=sources)
                    replacement = suggestion.pop('replacement')
                    report['proposal'] = suggestion
                    checkpoint(db, mid, 'workspace_proposed', 'awaiting_approval', report, replacement=replacement)
        except (OSError, ValueError) as exc:
            report['reason'] = reason
            report['detail'] = str(exc)[:512]
            checkpoint(db, mid, 'workspace_blocked', 'failed', report, replacement=replacement)
        return get(db, mid)


def dispatch(request):
    method = request['method']
    fields = {'workspace.fix.create': {'path', 'filename', 'goal', 'lifetime'},
              'workspace.fix.get': {'mission_id'}, 'workspace.fix.resume': {'mission_id', 'approve'}}
    if method not in fields or set(request) - {'method', 'version'} - fields[method]:
        raise ValueError('Unknown workspace method or argument.')
    with closing(agent_terminal.open_history()) as db:
        db.executescript(supervisor.SCHEMA)
        if method == 'workspace.fix.create':
            return create(db, request.get('path'), request.get('filename'), request.get('goal'),
                          request.get('lifetime', 900))
        mid = request.get('mission_id')
        if type(mid) is not int or not 1 <= mid < 2**63-1:
            raise ValueError('Invalid mission ID.')
        if method == 'workspace.fix.get':
            return get(db, mid)
        if 'approve' in request and request['approve'] is None:
            raise ValueError('Expected the SHA-256 of the reviewed proposal.')
        return advance(db, mid, request.get('approve'))
