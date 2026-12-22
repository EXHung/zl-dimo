"""Offline test. Run with the DIMO backend virtualenv and a trusted linux-production checkout."""
import csv, io, json, sys, unittest
from pathlib import Path
root = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(root/"tests"))
sys.path.insert(0, str(root/"app/backend/imports"))
import test_integration_sync as t
import hotel_contract_v3 as v3
from prepare_v3 import build

class Partial(t.ContractV3PushTests):
    def draft(self):
        return build(self.csv, {("lanrung","chg_child"):"Mẫu thử chưa rõ đơn vị tính cho trẻ."},v3)

    def test_scoped(self):
        original = self.draft()
        client, full = self.key()
        with self.app() as c:
            res = self.send(c,full,csv=original, verification="verified")
            self.assertEqual(res["result"],"IMPORTED",res)
            self.assertGreaterEqual(res["blocked_rows"],1)
            again = self.send(c,full,csv=original, verification="verified")
            self.assertEqual(again["result"],"UNCHANGED")
        status = self.rows()
        self.assertEqual(status["rate"],[("APPROVED",2)])
        self.assertEqual(status["charge"],[("CANDIDATE",None)])
        charge = self.s.query(t.m.HotelContractCharge).one()
        self.assertEqual(charge.effective_state, "BLOCKED")
        print("SCOPED",res["result"],status,charge.effective_state,again["result"])

    def test_missing_unit(self):
        rows=list(csv.reader(io.StringIO(self.csv)))
        for r in rows:
            if r[1]=="CHARGE":
                obj=json.loads(r[5])
                obj["charge_unit"]=None
                r[5]=json.dumps(obj)
        b=io.StringIO()
        csv.writer(b).writerows(rows)
        self.csv=b.getvalue()
        self.assertTrue(v3.parse_rows(rows)[1])
        new=self.draft()
        raw, issues=v3.parse_rows(csv.reader(io.StringIO(new)))
        self.assertEqual(issues,[])
        ch=next(x for x in raw if x.record_type=="CHARGE")
        self.assertEqual(ch.payload['charge_unit'],'UNSPECIFIED')
        self.assertEqual(ch.payload['effective_state'],'BLOCKED')
        client, full = self.key()
        with self.app() as c:
            self.assertEqual(self.send(c,full,csv=self.csv)["result"],"INVALID")
            result=self.send(c,full,csv=new)
            self.assertEqual(result["result"],"IMPORTED",result)
            self.assertEqual(result["approved_rows"],0)
        print("MISSING_UNIT INVALID -> IMPORTED, unverified, none approved")

    def test_wide_blocker(self):
        rows=list(csv.reader(io.StringIO(self.draft())))
        p=json.loads(rows[-1][5])
        p["related_records"]=["src1"]
        rows[-1][5]=json.dumps(p)
        out=io.StringIO()
        csv.writer(out).writerows(rows)
        client,full=self.key()
        with self.app() as c:
            result=self.send(c,full,csv=out.getvalue(),verification="verified")
            self.assertEqual(result["result"],"IMPORTED")
        self.assertEqual(self.rows()['rate'],[("CANDIDATE",None)])
        print("SOURCE_BLOCKER",self.rows())

    def test_isolate_then_supplement(self):
        from partition import recover
        rows=list(csv.reader(io.StringIO(self.csv)))
        ch=next(r for r in rows if r[1]=="CHARGE")
        obj=json.loads(ch[5])
        obj["currency"]="???"
        ch[5]=json.dumps(obj)
        b=io.StringIO()
        csv.writer(b).writerows(rows)
        env=recover(b.getvalue(),v3)
        self.assertEqual(env["held"][0]["row"],ch)
        self.assertFalse(env["ledger_complete"])
        self.assertEqual(len(env["held"]),1)
        client,full=self.key()
        with self.app() as c:
            self.assertEqual(self.send(c,full,csv=b.getvalue())["result"],"INVALID")
            first=self.send(c,full,csv=env["draft_csv"],verification=env["verification"])
            self.assertEqual(first["result"],"IMPORTED",first)
            self.assertEqual(first["approved_rows"],0)
            self.assertEqual(len(self.rows()["rate"]),1)
            self.assertEqual(self.rows()["charge"],[])
            second=self.send(c,full,csv=self.csv)
            self.assertEqual(second["result"],"IMPORTED",second)
            self.assertEqual(second["new_rows"],1,second)
            self.assertEqual(self.send(c,full,csv=self.csv)["result"],"UNCHANGED")
        self.assertEqual(len(self.rows()["rate"]),1)
        self.assertEqual(len(self.rows()["charge"]),1)
        print("SUPPLEMENT",first["result"],second["new_rows"],"new, replay unchanged")

    def test_recovery_keeps_reviews(self):
        from partition import recover
        rows=list(csv.reader(io.StringIO(self.csv)))
        for r in rows:
            if r[1]=="CHARGE":
                r[5]="{"
            elif r[1]=="REVIEW_ITEM":
                obj=json.loads(r[5])
                obj["related_records"]=["chg_child","rate_dlx_low_wd"]
                r[5]=json.dumps(obj)
        b=io.StringIO()
        csv.writer(b).writerows(rows)
        with self.assertRaises(ValueError):
            recover(b.getvalue(),v3)

    def test_isolate_dependent_warning_and_restore_both(self):
        from partition import recover
        rows=list(csv.reader(io.StringIO(self.csv)))
        rv=next(r for r in rows if r[1]=="REVIEW_ITEM")
        review=json.loads(rv[5])
        review.update(related_records=["chg_child"],severity="WARNING")
        rv[5]=json.dumps(review)
        fixed=io.StringIO()
        csv.writer(fixed).writerows(rows)
        ch=next(r for r in rows if r[1]=="CHARGE")
        ch[5]="{"
        b=io.StringIO()
        csv.writer(b).writerows(rows)
        env=recover(b.getvalue(),v3)
        self.assertEqual([x["row"] for x in env["held"]],[ch,rv])
        self.assertEqual([x["id"] for x in env["issues"]],["chg_child"])
        self.assertFalse(env["ledger_complete"])
        client,full=self.key()
        with self.app() as c:
            first=self.send(c,full,csv=env["draft_csv"])
            self.assertEqual(first["result"],"IMPORTED")
            self.assertEqual(first["approved_rows"],0)
            second=self.send(c,full,csv=fixed.getvalue())
            self.assertEqual(second["new_rows"],2,second)
            self.assertEqual(self.send(c,full,csv=fixed.getvalue())["result"],"UNCHANGED")
        self.assertEqual(len(self.rows()["rate"]),1)
        self.assertEqual(len(self.rows()["charge"]),1)
        self.assertEqual(self.s.query(t.m.HotelContractReviewItem).count(),1)
        print("LINKED warning and charge restored once, room rate retained")
        review["severity"]="BLOCKER"
        rv[5]=json.dumps(review)
        out=io.StringIO()
        csv.writer(out).writerows(rows)
        with self.assertRaises(ValueError):
            recover(out.getvalue(),v3)

    def test_new_version_after_blocked_import(self):
        # A blocked charge already exists. Reusing its ID must not edit it in place.
        original=self.draft()
        old_rows=list(csv.reader(io.StringIO(original)))
        ch=next(r for r in csv.reader(io.StringIO(self.csv)) if r[1]=="CHARGE")
        ch[2]="chg_child_reconciled_v2"
        b=io.StringIO()
        csv.writer(b).writerows(old_rows+[ch])
        client,full=self.key()
        with self.app() as c:
            first=self.send(c,full,csv=original,verification="verified")
            self.assertEqual(first["result"],"IMPORTED")
            conflict=self.send(c,full,csv=self.csv)
            self.assertEqual(conflict["result"],"CONFLICT",conflict)
            self.assertEqual(len(self.rows()["charge"]),1)
            second=self.send(c,full,csv=b.getvalue())
            self.assertEqual(second["result"],"IMPORTED",second)
            self.assertEqual(second["new_rows"],1)
            self.assertEqual(second["approved_rows"],0)
            self.assertEqual(self.send(c,full,csv=b.getvalue())["result"],"UNCHANGED")
        self.assertEqual(self.rows()["rate"],[("APPROVED",2)])
        self.assertEqual(self.rows()["charge"].count(("CANDIDATE",None)),2)
        statuses=[x.effective_state for x in self.s.query(t.m.HotelContractCharge).all()]
        self.assertCountEqual(statuses,["BLOCKED","CANDIDATE"])
        print("VERSION old ID conflicts, 1 new candidate added, original blocked, room rate retained")

    def test_mismatch_and_invalid_reference(self):
        with self.assertRaises(ValueError):
            build(self.csv,{("other","chg_child"):"test"},v3)
        with self.assertRaises(ValueError):
            build(self.csv.replace('""source_ref"":""src1""','""source_ref"":""bad""'),{},v3)

if __name__=="__main__":
    unittest.main(verbosity=2)
