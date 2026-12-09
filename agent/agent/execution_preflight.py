"""Read existing outcomes and reuse executor validation, without executing work."""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

from .execution_failure import execution_failure, normalize_execution_failure
from .output_selection import latest_effective_node_runs
from .v2 import (V2Executor, _PAID, _TEMPLATE, _operation_image_model, _operation_text_model,
                 _condition_port, resolve_node_inputs, selected_order, validate_executable_graph,
                 execution_fingerprint, _validate_execution_nodes)


def _sources(value):
    if not isinstance(value, dict):
        return set()
    if value.get('type') == 'ref':
        return {value['content'][0]}
    if value.get('type') == 'template':
        return {match.group(1) for match in _TEMPLATE.finditer(value.get('content', ''))}
    if value.get('type') == 'collection':
        return set().union(*(_sources(member) for member in value['content']))
    return set()


def inspect_execution_inputs(snapshot, scope='all', node_id=None, image_model_name=None, *, asset_reader=None):
    task=snapshot['task'];graph=task['graph'];result={'failures':[],'deferredNodeIds':[],'checkedNodeIds':[],'selectedNodeIds':[],
        'deferredActivationNodeIds':[],'inactiveNodeIds':[], 'deferredReferenceNodeIds':[]}
    try:
        nodes,order,incoming=selected_order(graph,scope,node_id)
        result['selectedNodeIds']=order
        # A lost API/worker acknowledgement can precede the first NodeRun.
        # Preserve that fence too, rather than treating an empty ledger as safe.
        for previous in snapshot.get('runs',[]):
            if previous.get('operation')!='execute' or previous.get('status') not in {'failed','unknown'}:continue
            records=[record for record in snapshot.get('nodeRuns',[]) if record.get('runId')==previous['id']]
            identified=any((normalize_execution_failure(record) or {}).get('recovery')=='verify' for record in records)
            if previous.get('status')=='failed':
                if records or previous.get('failure'):continue
                attempted=previous.get('imageNodeIds') or []
                uncertain=set(attempted)
            else:
                if previous.get('dispatchUnconfirmed') is False or identified and previous.get('dispatchUnconfirmed') is not True:continue
                try:_,attempted,_=selected_order(graph,previous.get('scope') or 'all',previous.get('nodeId'))
                except ValueError:attempted=[]
                # Unidentified dispatch still has a broad fence. A confirmed
                # node-scoped outcome above must not expand into today's graph.
                uncertain=set(previous.get('imageNodeIds') or [])|{ident for ident in attempted if nodes[ident]['type'] in _PAID}
            for ident in sorted(uncertain & set(order)):
                result['failures'].append(execution_failure(RuntimeError('Execution acknowledgement is unknown; verify saved attempts and provider receipts first'),phase='execution',node=nodes[ident],paid=True))
        # An unresolved attempt remains a fence even if someone edits its inputs.
        for record in snapshot.get('nodeRuns',[]):
            if record.get('nodeId') in order and record.get('nodeType') in _PAID:
                problem=normalize_execution_failure(record,paid=True)
                if problem and problem['recovery']=='verify':result['failures'].append(problem)
        if result['failures']:return result
        validate_executable_graph(graph,scope,node_id,image_model_name=image_model_name)
    except ValueError as exc:
        owner=nodes.get(getattr(exc,'node_id',None)) if 'nodes' in locals() else None
        result['failures'].append(execution_failure(exc,phase='validation',node=owner,paid=bool(owner and owner['type'] in _PAID)))
        return result
    assets={asset['id']:asset for asset in snapshot.get('assets',[])}
    # Model outputs depend on the admitted model snapshot and forced targets. They
    # are checked by the executor; do not predict or replay them during preview.
    cached={record['nodeId']:deepcopy(record) for record in latest_effective_node_runs(snapshot)
            if record.get('status')=='succeeded' and nodes.get(record.get('nodeId'),{}).get('type') not in _PAID}
    for view in snapshot.get('canvasImages',[]):
        output=cached.get(view.get('nodeId'),{}).get('outputs',{}).get(view.get('output'))
        item=(output[view['index']] if 0<=view['index']<len(output) else None) if isinstance(output,list) else output
        if isinstance(item,dict) and item.get('assetId')!=view.get('current',{}).get('assetId'):
            cached.pop(view['nodeId'],None) # Current canvas selection needs admission-time resolution.
    if scope in {'node','downstream'}:
        affected={node_id}
        for _ in nodes:
            expanded=affected|{edge['targetNodeID'] for edge in graph['edges'] if edge['sourceNodeID'] in affected}
            if expanded==affected:break
            affected=expanded
        cached={key:value for key,value in cached.items() if key not in affected}
    outputs,ports={},{}
    byte_cache = {}
    def read_asset(owner, ident):
        if owner != task['id']:
            raise ValueError('Reference image belongs to another task')
        if ident not in byte_cache:
            byte_cache[ident] = asset_reader(ident)
        return byte_cache[ident]
    validator=V2Executor(SimpleNamespace(asset=read_asset) if asset_reader is not None else None,
                         model=object(),image_model=image_model_name or object())
    for ident in order:
        node=nodes[ident];edges=incoming[ident]
        opened=not edges or any(edge['sourceNodeID'] in ports and (ports[edge['sourceNodeID']] is None or ports[edge['sourceNodeID']]==edge.get('sourcePortID')) for edge in edges)
        uncertain=any(edge['sourceNodeID'] not in ports for edge in edges)
        if not opened:
            if uncertain:
                result['deferredNodeIds'].append(ident);result['deferredActivationNodeIds'].append(ident)
            else:
                ports[ident]='inactive';result['inactiveNodeIds'].append(ident)
            continue
        values=node.get('data',{}).get('inputsValues') or {}
        dependencies=set().union(*(_sources(value) for value in values.values())) if values else set()
        dependencies|={match.group(1) for value in (node.get('data',{}).get('config') or {}).values() if isinstance(value,str) for match in _TEMPLATE.finditer(value)}
        if dependencies-set(outputs):
            result['deferredNodeIds'].append(ident)
            if node['type']!='condition':ports[ident]=None
            continue
        try:
            _validate_execution_nodes(nodes,[ident],image_model_name)
            config,inputs=resolve_node_inputs(node,outputs,assets,task['id'])
            if node['type'] in _PAID:
                if node['type']=='llm':
                    selected=_operation_text_model(validator.model,inputs)
                    validator.model=selected;validator.vision_model=selected if inputs.get('images') else None
                else:
                    selected=_operation_image_model(image_model_name,node['type'])
                    validator.image_model=SimpleNamespace(model=selected) if isinstance(selected,str) else selected or object()
                validator._preflight_paid(node,config,inputs,assets,
                    task_id=task['id'] if node['type']!='llm' and asset_reader is not None else None)
                if node['type']!='llm' and asset_reader is None and (inputs.get('image') or inputs.get('references')):
                    result['deferredNodeIds'].append(ident)
                    result['deferredReferenceNodeIds'].append(ident)
                    ports[ident]=None
                    continue
            result['checkedNodeIds'].append(ident)
            if node['type'] in {'input','text.template'} and node.get('definitionVersion',1)==1:
                outputs[ident]=validator._execute_builtin(node,config,inputs,task['id'],assets,{}, {})
            elif ident in cached and cached[ident].get('inputHash')==execution_fingerprint(node,config,inputs):
                outputs[ident]=cached[ident]['outputs']
            if node['type']=='condition':
                if ident in outputs:ports[ident]=_condition_port(outputs[ident])
            else:ports[ident]=None
        except (ValueError,KeyError,FileNotFoundError) as exc:
            result['failures'].append(execution_failure(exc,phase='validation',node=node,paid=node['type'] in _PAID))
    return result
