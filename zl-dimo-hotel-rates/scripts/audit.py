"""Reverse check source units independently of export. Warnings are not new charges."""
import argparse
import csv
import json
import re
from pathlib import Path

MONEY=re.compile(r"(?<!\d)(?:\d{1,3}(?:[.,\s]\d{3})+(?!\d)|\d{5,}|\d+(?:[.,]\d+)?\s*(?:%|k\b|nghìn|triệu|vnd|₫|đồng))",re.I)
TERMS=re.compile(r"phụ thu|phí\b|bắt buộc|miễn\b|tối thiểu|ngoại trừ|không áp dụng|bao gồm|chưa gồm|giường phụ|trẻ em|cộng dồn|surcharge|compulsory|excluding|except|mandatory|waiver|blackout|extra bed|minimum stay",re.I)


def policy_signals(rows):
    for row in rows:
        if row["record_type"]!="POLICY":
            continue
        p=json.loads(row["payload_json"])
        s=p.get("normalized_rule_vi") or ""
        if MONEY.search(s) or p.get("flat_fee") is not None or p.get("penalty_percent") is not None:
            yield {"id":row["record_id"],"source":p.get("source_ref"),"where":p.get("page_ref"),
                   "values":[m.group() for m in MONEY.finditer(s)],"action":"MAP_OR_JUSTIFY"}


def reconcile(expected, units, mapping, records):
    """expected is a physical inventory of page/sheet/image IDs.
    units are independently read blocks {id,part,text}. mapping is keyed by block ID.
    records are known record IDs for this one hotel and version.
    """
    if not expected or len(set(expected))!=len(expected) or not all(isinstance(x,str) and x.strip() for x in expected):
        raise ValueError("Missing or repeated source identity")
    hits=[]
    seen=set()
    covered=set()
    for u in units:
        uid=u["id"]
        if not uid or uid in seen or u["part"] not in expected:
            raise ValueError("Repeated block or unknown source")
        seen.add(uid)
        s=u.get("text") or ""
        if not s.strip():
            hits.append([uid,"UNREADABLE_BLOCK"])
            continue
        covered.add(u["part"])
        match=mapping.get(uid,{})
        refs=match.get("refs")
        if match.get("disposition")=="EXCLUDE" and str(match.get("reason") or "").strip():
            continue
        if not isinstance(refs,list) or not refs or not all(x in records for x in refs):
            hits.append([uid,"UNMAPPED_RULE" if TERMS.search(s) or MONEY.search(s) else "UNCLASSIFIED_BLOCK"])
            continue
        # Compare occurrences, not only distinct prices. Require row-level evidence for every number.
        expected_tokens=[m.group() for m in MONEY.finditer(s)]
        links=match.get("money",[])
        if (not isinstance(links,list) or not all(isinstance(a,dict) and a.get("ref") in refs
                                                  and a.get("field") for a in links)
                or [a.get("token") for a in links]!=expected_tokens):
            hits.append([uid,"UNACCOUNTED_VALUE"])
        if TERMS.search(s) and not str(match.get("rule_check") or "").strip():
            hits.append([uid,"CHECK_EXCEPTION"])
    hits.extend([k,"MISSING_PART"] for k in sorted(set(expected)-covered))
    hits.extend([k,"UNKNOWN_BLOCK"] for k in sorted(set(mapping)-seen))
    return hits


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("input",type=Path)
    p.add_argument("--ledger",action="store_true")
    args=p.parse_args()
    with args.input.open(encoding="utf-8-sig",newline="") as f:
        out=reconcile(**json.load(f)) if args.ledger else list(policy_signals(csv.DictReader(f)))
    print(json.dumps(out,ensure_ascii=False,indent=2))
