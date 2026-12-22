"""Prepare an offline draft for the DIMO V3 parser. No calls, approvals, or DB writes."""
import argparse, csv, io, json, os, sys
from pathlib import Path


def build(data, unresolved, v3):
    """Only mark new CHARGE rows. Do not edit records already imported."""
    raw = list(csv.reader(io.StringIO(data, newline="")))
    if not raw or tuple(raw[0]) != v3.HEADER or any(len(row) != 6 for row in raw):
        raise ValueError("Invalid CSV shape")
    known = {(row[3], row[2]) for row in raw[1:]}
    if len(known) != len(raw)-1:
        raise ValueError("Duplicate record ID")
    added, matched = [], set()
    for row in raw[1:]:
        rid, hotel = row[2:4]
        key = (hotel, rid)
        if key not in unresolved:
            continue
        reason = unresolved[key]
        if row[1] != "CHARGE" or not isinstance(reason, str) or not reason.strip():
            raise ValueError("Expected new CHARGE and nonempty reason")
        obj = json.loads(row[5])
        obj.update(effective_state="BLOCKED", blocked_reason=reason)
        if not obj.get("charge_unit"):
            obj["charge_unit"] = "UNSPECIFIED"
        row[5] = json.dumps(obj, ensure_ascii=False, separators=(",",":"))
        review = dict(kind="AMBIGUITY", severity="BLOCKER", related_records=[rid],
                      subject="Cần đối chiếu phụ thu", description_vi=reason, source_values=None,
                      source_ref=obj["source_ref"], page_ref=obj.get("page_ref"))
        import hashlib
        note_id = "fee_review_" + hashlib.sha256((hotel+"|"+rid).encode()).hexdigest()[:20]
        added.append([row[0], "REVIEW_ITEM", note_id, hotel, "CREATE",
                      json.dumps(review, ensure_ascii=False, separators=(",",":"))])
        matched.add(key)
    if matched != set(unresolved):
        raise ValueError("Missing or mismatched hotel/charge ID")
    records, issues = v3.parse_rows(raw + added)
    if issues:
        raise ValueError("Invalid V3 draft: " + str(issues[:3]))
    out = io.StringIO(newline="")
    csv.writer(out, lineterminator="\n").writerows(raw+added)
    return out.getvalue()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("new_csv", type=Path)
    p.add_argument("issues", type=Path, help="List of {hotel_ref,record_id,reason} for NEW charge rows")
    p.add_argument("output", type=Path)
    p.add_argument("--imports", type=Path, required=True, help="Trusted DIMO app/backend/imports directory")
    args = p.parse_args()
    sys.path.insert(0, str(args.imports.resolve()))
    import hotel_contract_v3
    items = json.loads(args.issues.read_text("utf-8-sig"))
    reasons = {(x["hotel_ref"], x["record_id"]):x["reason"] for x in items}
    if len(reasons) != len(items):
        raise ValueError("Combine reasons for a charge before preparing its review")
    text = build(args.new_csv.read_text("utf-8-sig"), reasons, hotel_contract_v3)
    with os.fdopen(os.open(args.output, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600),"w",encoding="utf-8",newline="") as f:
        f.write(text)
    print("Validated locally. Draft only. No approvals or uploads.")
