"""Versioned, private casebook. No network or model training. Python 3.10+."""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import unicodedata
from pathlib import Path

DEFAULT = Path.home()/".local/share/zl-dimo-hotel-rates/experience.sqlite3"


def fold(s):
    return "".join(c for c in unicodedata.normalize("NFD",s.casefold().replace("đ","d"))
                   if not unicodedata.combining(c))


def connect(path):
    os.umask(0o077)
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    conn=sqlite3.connect(path)
    conn.row_factory=sqlite3.Row
    conn.execute("""CREATE TABLE IF NOT EXISTS lessons(
        rev INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, case_id TEXT NOT NULL,
        problem TEXT NOT NULL, data TEXT NOT NULL, added_utc TEXT DEFAULT CURRENT_TIMESTAMP)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS work(
        job_key TEXT PRIMARY KEY, revision INTEGER, source_sig TEXT, status TEXT,
        tries INTEGER, next_action TEXT, evidence TEXT, updated_utc TEXT DEFAULT CURRENT_TIMESTAMP)""")
    return conn


def signature(data):
    return hashlib.sha256(json.dumps(data,ensure_ascii=False,sort_keys=True,
                                     separators=(",",":")).encode()).hexdigest()


def ingest(db, catalog, root=None):
    seen=set()
    inserted=0
    sources=catalog["sources"]
    for name,digest in sources.items():
        if not re.fullmatch(r"[a-f0-9]{64}",digest) or Path(name).name!=name or name in (".",".."):
            raise ValueError("Invalid source index")
        if root is not None:
            p=(root/name).resolve()
            if p.parent!=root.resolve() or hashlib.sha256(p.read_bytes()).hexdigest()!=digest:
                raise ValueError("Source changed: "+name)
    with db:
        for x in catalog["cases"]:
            if not all(isinstance(x.get(k),str) and x[k].strip() for k in
                       ("id","problem","heading","locator","decision","evidence","action")):
                raise ValueError("Missing evidence or decision")
            if x["id"] in seen or not isinstance(x["refs"],list) or not x["refs"]:
                raise ValueError("Duplicate case or missing source")
            seen.add(x["id"])
            row={**x,"sources":{n:sources[n] for n in x["refs"]},"version":catalog["version"]}
            key=signature(row)
            cur=db.execute("INSERT OR IGNORE INTO lessons(digest,case_id,problem,data) VALUES(?,?,?,?)",
                           (key,x["id"],x["problem"],json.dumps(row,ensure_ascii=False)))
            if not cur.rowcount:
                continue
            inserted+=1
            if row["decision"] in {"REVIEW","RECHECK_SOURCE","REACQUIRE","NEEDS_INPUT"}:
                action={"REACQUIRE":"GET_ORIGINAL","NEEDS_INPUT":"SHOW_OPTIONS"}.get(row["decision"],"SECOND_READER")
                db.execute("INSERT INTO work VALUES(?,?,?,'PENDING',0,?,'',CURRENT_TIMESTAMP)",
                           (key,cur.lastrowid,signature(row["sources"]),action))
    return inserted


def advance(db,key,proof=None):
    with db:
        r=db.execute("SELECT * FROM work WHERE job_key=?",(key,)).fetchone()
        if not r or r["status"]=="RESOLVED":
            raise ValueError("Unknown or resolved job")
        if proof is not None:
            p=db.execute("SELECT rev,case_id,data FROM lessons WHERE digest=?",(proof,)).fetchone()
            original=db.execute("SELECT case_id FROM lessons WHERE rev=?",(r["revision"],)).fetchone()
            if (not p or p["rev"]<=r["revision"] or p["case_id"]!=original["case_id"] or
                    json.loads(p["data"])["decision"] not in {"RECONCILED","EXCLUDE","NO_RATE"}):
                raise ValueError("Resolution needs a newer evidence-backed decision for this case")
            status,action="RESOLVED","REPLAY_GUARD"
        else:
            if r["status"]=="WAIT_EVIDENCE" or r["next_action"]=="SHOW_OPTIONS":
                raise ValueError("Wait for changed evidence or a booking choice")
            status,action=(("PENDING","CHECK_ANNEX") if r["tries"]==0 else
                           ("WAIT_EVIDENCE","RETRY_ON_SOURCE_CHANGE"))
        db.execute("""UPDATE work SET tries=tries+1,status=?,next_action=?,evidence=?,
                      updated_utc=CURRENT_TIMESTAMP WHERE job_key=?""",(status,action,proof or "",key))
        return action


def search(db,query):
    terms=fold(query).split()
    for r in db.execute("SELECT * FROM lessons ORDER BY rev DESC"):
        if all(t in fold(r["data"]) for t in terms):
            yield dict(rev=r["rev"],key=r["digest"],case=json.loads(r["data"]))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db",type=Path,default=DEFAULT)
    sub=parser.add_subparsers(dest="cmd",required=True)
    ins=sub.add_parser("record")
    ins.add_argument("catalog",type=Path)
    ins.add_argument("--sources",type=Path)
    s=sub.add_parser("search")
    s.add_argument("query",nargs="?",default="")
    sub.add_parser("queue")
    a=sub.add_parser("advance")
    a.add_argument("key")
    a.add_argument("--proof")
    args=parser.parse_args()
    db=connect(args.db)
    if args.cmd=="record":
        print("Inserted",ingest(db,json.loads(args.catalog.read_text("utf-8-sig")),args.sources))
    elif args.cmd=="search":
        for hit in search(db,args.query):
            print(json.dumps(hit,ensure_ascii=False))
    elif args.cmd=="queue":
        for r in db.execute("""SELECT job_key,case_id,problem,status,tries,next_action FROM work
                              JOIN lessons ON revision=rev WHERE status!='RESOLVED' ORDER BY revision"""):
            print(json.dumps(dict(r),ensure_ascii=False))
    else:
        print(advance(db,args.key,args.proof))
    db.close()


if __name__=="__main__":
    main()
