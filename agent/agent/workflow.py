"""Business graph dependency ordering."""


SUPPORTED = {"source", "plan", "image", "compose", "review", "export"}


def execution_order(graph: dict, targets: list[str] | None = None) -> list[str]:
    nodes = {n["id"]: n for n in graph["nodes"]}
    parents = {key: [] for key in nodes}
    children = {key: [] for key in nodes}
    for edge in graph["edges"]:
        parents[edge["targetNodeID"]].append(edge["sourceNodeID"])
        children[edge["sourceNodeID"]].append(edge["targetNodeID"])
    roots = list(nodes) if targets is None else []
    if targets is not None:
        def include_descendants(key):
            if key not in nodes:
                raise ValueError("Workflow node missing")
            if key in roots:
                return
            roots.append(key)
            for child in children[key]:
                include_descendants(child)
        for target in targets:
            include_descendants(target)
    visited, visiting, result = set(), set(), []

    def visit(key):
        if key not in nodes or nodes[key]["type"] not in SUPPORTED:
            raise ValueError("Unsupported or missing workflow node")
        if key in visiting:
            raise ValueError("Workflow cycle")
        if key in visited:
            return
        visiting.add(key)
        for parent in parents[key]:
            visit(parent)
        visiting.remove(key)
        visited.add(key)
        result.append(key)

    for key in roots:
        visit(key)
    return result


def run_order(graph: dict, targets: list[str] | None, handler):
    nodes = {n["id"]: n for n in graph["nodes"]}
    results = []
    for key in execution_order(graph, targets):
        results.append(handler(nodes[key]))
    return results
