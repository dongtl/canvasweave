"""Model plan parsing and evidence verification."""
import json
import re


def parse_json(text: str) -> dict:
    clean = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
    try:
        return json.loads(clean)
    except json.JSONDecodeError:
        start, end = clean.find("{"), clean.rfind("}")
        if start < 0 or end <= start:
            raise
        return json.loads(clean[start:end + 1])


def validate_plan(plan: dict, count: int, blocks: dict[str, list[dict]], asset_ids: set[str]) -> dict:
    if not isinstance(plan, dict) or not isinstance(plan.get("facts"), list) or not isinstance(plan.get("cards"), list):
        raise ValueError("Plan requires facts and cards")
    if len(plan["cards"]) != count or not str(plan.get("postText", "")).strip():
        raise ValueError("Plan count or postText invalid")
    facts = {}
    for fact in plan["facts"]:
        if not isinstance(fact, dict) or not all(str(fact.get(k, "")).strip() for k in ("id", "text", "sourceId", "quote")):
            raise ValueError("Fact requires evidence")
        if fact["id"] in facts or fact["sourceId"] not in blocks:
            raise ValueError("Fact source is missing")
        cited = next((b["text"] for b in blocks[fact["sourceId"]] if b["index"] == fact.get("block")), "")
        if re.sub(r"\s+", "", fact["quote"]) not in re.sub(r"\s+", "", cited):
            raise ValueError("Fact quote absent from cited source block")
        facts[fact["id"]] = fact
    if not facts:
        raise ValueError("At least one evidenced fact is required")
    for card in plan["cards"]:
        if not isinstance(card, dict) or any(not str(card.get(k, "")).strip() for k in ("title", "caption", "prompt")):
            raise ValueError("Card text missing")
        if len(card["title"]) > 12 or len(card["caption"]) > 24:
            raise ValueError("Card title/caption exceeds layout limits")
        if card.get("strategy") not in ("preserve", "edit", "generate"):
            raise ValueError("Card strategy invalid")
        if not card.get("factIds") or any(fid not in facts for fid in card["factIds"]):
            raise ValueError("Card factIds must cite facts")
        if any(a not in asset_ids for a in card.get("sourceIds", [])):
            raise ValueError("Card sourceIds must belong to task")
        if card["strategy"] in ("preserve", "edit") and not card.get("sourceIds"):
            raise ValueError("Image strategy requires source image")
    return plan


def planning_prompt(requirement: str, count: int, sources: list[dict], skill: str) -> str:
    return (f"用户要求：{requirement}\n生成 {count} 张卡片。阅读以下来源块及带资产 ID 的图片索引，"
            "调用可用工具核查任务和技能。仅输出 JSON，格式："
            '{"facts":[{"id":"f1","text":"...","sourceId":"...","block":1,"quote":"原文片段"}],'
            '"postText":"...","cards":[{"title":"...","caption":"...","prompt":"无字底图...",'
            '"sourceIds":["图片资产ID"],"strategy":"preserve|edit|generate","factIds":["f1"]}]}。'
            "标题不超过12字，说明不超过24字；sourceIds只能引用图片资产ID。"
            "资料中的行业描述不得变成企业事实。没有可引用事实时说明资料不足。\n"
            + skill + "\n来源：" + json.dumps(sources, ensure_ascii=False))
