"""Current node output batches shared by delivery checks and automatic attachments."""


def latest_effective_node_runs(snapshot: dict) -> list[dict]:
    """Snapshot ledger order is chronological; retain entire batches, not max versions."""
    graph = (snapshot.get('task') or {}).get('graph') or {}
    active = {node['id'] for node in graph.get('nodes', [])} if 'nodes' in graph else None
    latest = {}
    for index, record in enumerate(snapshot.get('nodeRuns', [])):
        if record.get('stale') or (active is not None and record.get('nodeId') not in active):
            continue
        if record.get('outputs'):
            key = record.get('nodeId') or record.get('id') or ('legacy', index)
            latest[key] = record
    return list(latest.values())
