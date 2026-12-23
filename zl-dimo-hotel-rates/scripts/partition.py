"""Create a LOCAL unverified recovery envelope. No API connection.
Only split isolated malformed terminal rows. Preserve every original row, including errors.
"""
import argparse
import csv
import hashlib
import io
import json
import os
import sys
from pathlib import Path

LEAVES={"CHARGE","ROOM_RATE","POLICY"}


def recover(data, v3):
    raw=list(csv.reader(io.StringIO(data,newline=""),strict=True))
    if (len(raw)<2 or tuple(raw[0])!=v3.HEADER or any(len(r)!=6 for r in raw)
            or len({r[3] for r in raw[1:]})!=1 or len({r[2] for r in raw[1:]})!=len(raw)-1):
        raise ValueError("Require one hotel, correct CSV layout and unique IDs")
    if any(r[1] in {"GEO","HOTEL_CORRECTION"} for r in raw[1:]):
        raise ValueError("Keep hotel edits out of recovery drafts")
    bad={}
    for i,r in enumerate(raw[1:],2):
        if r[1] not in LEAVES:
            continue
        if r[0]!=v3.SCHEMA_VERSION or r[4]!="CREATE" or not v3._ID_RE.fullmatch(r[2]):
            raise ValueError("Invalid identity or operation")
        try:
            p=json.loads(r[5])
            errors=v3.validate_payload(r[1],p)
        except (ValueError,TypeError,KeyError,AttributeError,ArithmeticError,RecursionError):
            errors=["Malformed payload"]
        if errors:
            bad[i]=errors
    # Keep an advisory note with its only missing targets, including the original IDs.
    # Shared notes and blockers are never removed from the review graph.
    leaves={raw[i-1][2] for i in bad}
    if not leaves:
        raise ValueError("No malformed terminal rows")
    for i,r in enumerate(raw[1:],2):
        if r[1]!="REVIEW_ITEM":
            continue
        p=json.loads(r[5])
        if (r[0]==v3.SCHEMA_VERSION and r[4]=="CREATE" and v3._ID_RE.fullmatch(r[2])
                and not v3.validate_payload("REVIEW_ITEM",p)
                and p["severity"] in {"WARNING","INFO"} and p["related_records"]
                and set(p["related_records"])<=leaves):
            bad[i]=["DEPENDENT_REVIEW: retain whole note with held targets"]
    good=[raw[0]]+[r for i,r in enumerate(raw[1:],2) if i not in bad]
    records,errors=v3.parse_rows(good)
    # References to a removed row, price ambiguity, malformed shared metadata
    # or a dangling review all require reconstruction from the source.
    if errors:
        raise ValueError("Rebuild shared references or resolve overlap: "+str(errors[:3]))
    if not bad or not any(x.record_type=="ROOM_RATE" for x in records):
        raise ValueError("No isolated malformed leaf or no remaining rate")
    held=[{"number":i,"row":raw[i-1],"errors":errors} for i,errors in bad.items()]
    out=io.StringIO(newline="")
    csv.writer(out,lineterminator="\n").writerows(good)
    assert len(records)+len(held)==len(raw)-1
    return {"draft_only":True,"verification":"unverified","ledger_complete":False,
            "original_sha256_utf8":hashlib.sha256(data.encode()).hexdigest(),
            "draft_csv":out.getvalue(),"held":held,"valid_rows":len(records),
            "issues":[{"id":x["row"][2],"scope":{"hotel":[x["row"][3]]}} for x in held
                      if x["row"][1] in LEAVES],
            "action":"REBUILD_SCOPE_FROM_SOURCE_BEFORE_QUOTING"}


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("new_csv",type=Path)
    p.add_argument("envelope",type=Path)
    p.add_argument("--imports",required=True,type=Path)
    a=p.parse_args()
    sys.path.insert(0,str(a.imports.resolve()))
    import hotel_contract_v3 as v3
    result=recover(a.new_csv.read_bytes().decode("utf-8-sig"),v3)
    with os.fdopen(os.open(a.envelope,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),"w",encoding="utf-8") as f:
        json.dump(result,f,ensure_ascii=False,indent=2)
    print("Local only:",result["valid_rows"],"valid records,",len(result["held"]),"to reconstruct.")
