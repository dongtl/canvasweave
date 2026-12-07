"""Small, user-facing projections of delivery and execution records."""
from __future__ import annotations

import re
from collections import Counter

from .diagnostics import public_diagnostic_text
from .output_selection import latest_effective_node_runs


def issue_text(issue, locale):
    if issue.get('code') == 'REFERENCE_COVERAGE_SOURCES_REQUIRED':
        return ('The acceptance plan still needs to identify which sources to compare.' if locale == 'en'
                else '验收计划还需标明每项成果应与哪些来源对照。')
    if locale == 'en':
        labels = {'ACCEPTANCE_REQUIRED':'No acceptance plan has been saved.',
            'IMAGE_ACCEPTANCE_REQUIRED':'The acceptance plan needs image deliverables.',
            'EXECUTION_PENDING':'An execution is queued or running.',
            'EXECUTION_UNKNOWN':'An execution result needs verification.',
            'BINDING_MISSING':'A deliverable is missing its output binding.',
            'BINDING_INVALID':'An output binding does not match the current graph.',
            'OUTPUT_UNAVAILABLE':'A required output is not available.',
            'CURRENT_INPUTS':'An output uses outdated inputs.',
            'REFERENCE_COVERAGE':'Actual image inputs do not cover the declared sources.',
            'OUTPUT_PROVENANCE':'The asset does not match its declared output node.',
            'OUTPUT_COUNT':'Output count or uniqueness does not match the acceptance plan.',
            'MEDIA_TYPE':'The output media type does not match the acceptance plan.',
            'IMAGE_IDENTITY_UNAVAILABLE':'An output or source lacks a verifiable storage identity.',
            'DELIVERY_REQUIREMENTS_CHANGED':'New user requirements need a current review.'}
        if issue.get('code') in labels:
            return labels[issue['code']]
    return _reason(issue.get('message'))


def _label(value):
    if not isinstance(value, str):
        return ''
    text = public_diagnostic_text(value)
    if re.fullmatch(r'[a-f0-9-]{32,}(?:\.[a-z0-9]+)?', text, re.IGNORECASE):
        return ''
    return text[:320]


def _reason(value):
    text = _label(value)
    return '' if re.search(r'\b(?:[a-f0-9]{32,}|[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+|inputItemIds|scopeHash|sourceHash)\b', text) else text


def check_findings(check, locale, limit=None):
    findings = list(check.get('findings', []))
    if findings and check.get('systemFindingCode') == 'ACTUAL_REFERENCE_MISSING':
        if locale == 'en':
            findings[-1] = 'At least one output has no reference image available for comparison.'
        if limit and len(findings) > limit:
            return [*findings[:limit-1], findings[-1]]
    return findings[:limit]


def saved_outputs(snapshot, related):
    """Use current successful batches. A source binding alone is not a produced file."""
    assets = {asset['id']: asset for asset in snapshot.get('assets', [])}
    nodes = {node['id']: node for node in snapshot.get('task', {}).get('graph', {}).get('nodes', [])}
    def files(value):
        if isinstance(value, list):
            for item in value:
                yield from files(item)
        if isinstance(value, dict):
            asset_id = value.get('assetId')
            if isinstance(asset_id, str) and asset_id in assets:
                yield assets[asset_id]
            for child in value.values():
                yield from files(child)
    result, seen_files, produced_values = [], set(), []
    for record in latest_effective_node_runs(snapshot):
        if record.get('runId') not in related or record.get('status') != 'succeeded':
            continue
        node = nodes.get(record.get('nodeId'), {})
        node_type = node.get('type') or record.get('nodeType')
        if node_type in {'input','condition'}:
            continue
        location = _label(node.get('data', {}).get('label'))
        for port, value in (record.get('outputs') or {}).items():
            if value is None or isinstance(value, (list, dict, str)) and not value:
                continue
            if node_type == 'document.extract' and port == 'data':
                continue  # Extraction metadata describes the text/files in this same batch.
            linked = list(files(value))
            for asset in linked:
                if asset.get('kind') != 'source' and asset['id'] not in seen_files:
                    result.append({'name': _label(asset.get('filename')), 'location': location,
                                   'kind': asset.get('mimeType'), 'version': asset.get('version')})
                    seen_files.add(asset['id'])
            if linked or port in {'images','files','file'} or isinstance(value, dict) and 'assetId' in value:
                continue
            if node_type == 'output' and value in produced_values:
                continue
            produced_values.append(value)
            result.append({'name': location or _label(port), 'location': location,
                           'kind': 'text/plain' if isinstance(value, str) else 'application/json'})
    return result


def report_facts(report, recovery, locale):
    en = locale == 'en'
    report = report or {}
    items = report.get('items') or []
    outputs, checks = [], []
    output_ids = set()
    for item in items:
        title = _label(item.get('description'))
        for index, output in enumerate(item.get('outputs', [])):
            output_ids.add(output.get('assetId') or (item.get('id'), output.get('nodeId'), output.get('output'), index))
            outputs.append({'name': title, 'location': 'canvas' if en else '画布',
                            'kind': output.get('mimeType'), 'version': output.get('version')})
        for check in item.get('checks', []):
            checks.append({'item': title, 'description': _label(check.get('description')),
                           'kind':check.get('kind'), 'rule':check.get('rule'),
                           'verdict': check.get('verdict'),
                           'findings': list(filter(None, map(_label, check_findings(check, locale, 3))))})
    # An acceptance item can describe a different part of the same file. Keep
    # the item evidence and canvas/file locations separate; never add their counts.
    locations = recovery.get('savedOutputs', [])
    issues = []
    for issue in report.get('issues', []):
        reason = issue_text(issue, locale)
        if reason and reason not in issues:
            issues.append(reason)
    for review in (report.get('session') or {}).get('reviews', []):
        for result in review.get('results', []):
            if (result.get('itemId'), result.get('checkId'), result.get('verdict')) == ('__goal__', 'requirement_coverage', 'not_checked'):
                issues.extend(reason for finding in result.get('findings', [])
                              if (reason := _label(finding)) and reason not in issues)
    problems = recovery.get('failures') or []
    config = [p for p in problems if p.get('recovery') == 'human']
    questions = [public_diagnostic_text(q['text'])[:640] for q in recovery.get('questions') or [] if isinstance(q.get('text'), str)]
    checks.sort(key=lambda check: check['verdict'] == 'passed')
    return {'goalStatus': recovery.get('goalStatus'), 'deliveryStatus': report.get('status'),
            'admissionStatus':recovery.get('admissionStatus'),
            'outputs': outputs[:16], 'locations': locations[:16], 'outputCount': len(output_ids) or len(locations),
            'checks': checks[:24], 'checkCounts': dict(Counter(check['verdict'] for check in checks)),
            'issues': issues[:12], 'issueCount': len(issues), 'pending': bool(recovery.get('pending')),
            'waitingUser': bool(recovery.get('waitingUser')), 'questions': list(filter(None, questions))[:8],
            'configuration': [_reason(p.get('message')) for p in config][:4],
            'failures': [_reason(p.get('message')) for p in problems if p not in config][:6],
            'unknownSubmission': bool(recovery.get('unknownNodeIds') or recovery.get('mode') == 'verify' or
                                      any(p.get('submission') == 'unknown' or p.get('recovery') == 'verify' for p in problems)),
            'recoveredAttempts': recovery.get('recoveredAttempts', 0)}


def smaller_report(facts, count):
    """Retain totals and outstanding conditions when a model has a small input ceiling."""
    return {**facts, 'detailLimited': True,
            **{key:facts[key][:count] for key in ('outputs','locations','checks','issues','failures','configuration','questions')},
            'earlierAssistantNote':facts['earlierAssistantNote'][:count*120],
            'request':facts['request'][:max(120,count*120)]}


def fallback_text(facts, locale, note=None, exhausted=False):
    en = locale == 'en'
    lines = []
    if exhausted:
        lines.append('Automatic recovery made no further progress. The task remains incomplete.' if en
                     else '自动修复暂未取得进展，任务尚未完成。')
    names = list(dict.fromkeys(o['name'] for o in facts['locations'] + facts['outputs'] if o.get('name')))
    if names:
        lines.append(('Saved on the canvas: ' if en else '画布上已保留的成果有：') + ('; ' if en else '、').join(names[:8]) + ('。' if not en else '.'))
    headlines = {
        'ready': ('The delivery checks have passed.', '当前交付验收已通过。'),
        'needs_plan': ('The acceptance plan is incomplete.', '交付验收计划尚未补齐。'),
        'not_checked': ('Acceptance checks are incomplete. Saved outputs are unverified drafts.', '已有成果仍是草稿，相关检查尚未完成。'),
        'needs_adjustment': ('Some results need changes before they pass review.', '部分成果未通过检查，还需调整。'),
        'waiting_run': ('Work is queued or running.', '任务仍在排队或执行中。'),
        'reviewing': ('The saved results are being reviewed.', '正在审阅已保存的成果。')}
    status = facts['deliveryStatus']
    if status in headlines:
        lines.append(headlines[status][0 if en else 1])
    if facts['pending'] and status != 'waiting_run':
        lines.append('Work is queued or running.' if en else '任务仍在排队或执行中。')
    if facts['admissionStatus'] == 'not_submitted':
        lines.append('This request did not start a new run.' if en else '这次请求没有启动新的执行。')
    if facts['unknownSubmission']:
        lines.append('An earlier submission outcome needs verification. Saved results are preserved.' if en else '先前的提交结果仍需核实，已保留现有成果。')
    lines.extend(facts['issues'][:4])
    for check in facts['checks'][:4]:
        if check['verdict'] in {'failed', 'not_checked'}:
            labels = {'count':('The output count','产物数量'), 'media_type':('The media type','素材类型'),
                      'independent':('Independent production','独立制作'),
                      'reference_coverage':('Source coverage','素材来源覆盖情况'),
                      'current_inputs':('Use of current inputs','输入是否为当前版本')}
            subject = labels.get(check['rule'], ('The acceptance check','该项验收'))[0 if en else 1] if check['kind'] == 'structural' else check['description'] or ('The acceptance check' if en else '该项验收')
            verdict = ((' has not been checked.' if en else '尚未核实。') if check['verdict'] == 'not_checked'
                       else (' did not pass review.' if en else '未通过检查。'))
            lines.append(subject + verdict)
            if check['kind'] != 'structural':
                lines.extend(check['findings'])
    if facts['failures']:
        lines.extend(filter(None, facts['failures']))
        if not any(facts['failures']):
            lines.append('An execution step failed and still needs attention.' if en else '有执行步骤失败，仍需处理。')
    if facts['configuration']:
        lines.append('Continuing requires attention to the current service configuration or access.' if en else '继续处理前，还需核对当前服务配置或访问权限。')
        lines.extend(facts['configuration'])
    if facts['questions'] or facts['waitingUser'] or facts['goalStatus'] == 'waiting_user':
        lines.append('The task is waiting for your input.' if en else '任务正在等待你的答复。')
        lines.extend(facts['questions'])
    if note:
        lines.append(note)
    elif facts['goalStatus'] == 'completed' and status in {None, 'ready'} and not (facts['pending'] or facts['unknownSubmission'] or facts['failures'] or facts['questions'] or facts['configuration']):
        lines.append('The goal is marked complete.' if en else '目标已标记为完成。')
    if not any(lines):
        lines.append('Completion has not been verified.' if en else '当前任务尚未验证完成。')
    return '\n'.join(dict.fromkeys(filter(None, lines)))
