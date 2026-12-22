"""These tests use generated cases only. No application, credentials, or network needed."""
import json
from pathlib import Path
import tempfile
import unittest
from guard import evaluate
from audit import reconcile, policy_signals
from memory import connect, ingest, search, advance


class Gate(unittest.TestCase):
    def setUp(self):
        self.q=dict(hotel="H",room="A",plan="P",nights=["2027-01-02","2027-01-03"],
                    extra_bed=False,has_child=False)
        self.issue={"id":"Q1","scope":{"hotel":["H"],"room":["A"],"extra_bed":[True]}}

    def check(self,**kwargs):
        return evaluate(self.q,[self.issue],ledger_complete=kwargs.get("ledger",True),
                        prices_complete=kwargs.get("prices",True))["decision"]

    def test_not_affected(self):
        self.assertEqual(self.check(),"CHECKABLE")
        self.q.update(extra_bed=True,room="B")
        self.assertEqual(self.check(),"CHECKABLE")

    def test_affected(self):
        self.q.update(extra_bed=True)
        self.assertEqual(self.check(),"BASE_ONLY")
        del self.q["extra_bed"]
        self.assertEqual(self.check(),"BASE_ONLY")

    def test_one_night(self):
        self.issue["scope"]={"night":["2027-01-03"]}
        x=evaluate(self.q,[self.issue],prices_complete=True,ledger_complete=True)
        self.assertEqual(x["affected"],{"Q1":["2027-01-03"]})
        self.issue["scope"]={"night":["2027-01-04"]}
        self.assertEqual(self.check(),"CHECKABLE")

    def test_incomplete(self):
        self.assertEqual(self.check(ledger=False),"RECHECK")
        self.assertEqual(self.check(prices=False),"NO_FULL_RATE")
        self.assertEqual(self.check(ledger="yes"),"RECHECK")

    def test_fail_closed(self):
        for scope in ({"bed":[False]}, {"extra_bed":[1]}, {"room":[]}, {"night":["2027-02-29"]}, None):
            self.issue["scope"]=scope
            self.assertEqual(self.check(),"RECHECK")
        self.issue["scope"]={}
        self.assertEqual(self.check(),"BASE_ONLY")

    def test_children(self):
        self.issue["scope"]={"has_child":[True]}
        self.assertEqual(self.check(),"CHECKABLE")
        self.q["has_child"]=True
        self.assertEqual(self.check(),"BASE_ONLY")


class Coverage(unittest.TestCase):
    def test_gap(self):
        self.assertCountEqual(reconcile(["p1","p2"],[dict(id="r",part="p1",text="miễn ăn sáng")],{},[]),
                              [["r","UNMAPPED_RULE"],["p2","MISSING_PART"]])

    def test_equal_amounts(self):
        units=[dict(id="r",part="p",text="Phụ thu A 200.000 và B 200.000")]
        a={"token":"200.000","ref":"a","field":"amount"}
        m={"r":dict(refs=["a","b"],money=[a],rule_check="Hai dịch vụ khác nhau")}
        self.assertEqual(reconcile(["p"],units,m,["a","b"]),[["r","UNACCOUNTED_VALUE"]])
        m["r"]["money"].append(dict(a,ref="b"))
        self.assertEqual(reconcile(["p"],units,m,["a","b"]),[])

    def test_policy(self):
        row={"record_type":"POLICY","record_id":"p","payload_json":json.dumps(
               {"normalized_rule_vi":"Cuối tuần 400k/500k, tối thiểu hai đêm"})}
        self.assertEqual(list(policy_signals([row]))[0]["values"],["400k","500k"])

    def test_missing_waiver(self):
        self.assertEqual(reconcile(["p"],[dict(id="u",part="p",text="trừ khi được miễn")],
                         {"u":{"refs":["a"]}},["a"]),[["u","CHECK_EXCEPTION"]])


class Experience(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.db=connect(Path(t.name)/"test.sqlite3")
        self.addCleanup(self.db.close)
        self.x=dict(version="1",sources={"test.pdf":"a"*64},
                    cases=[dict(id="X",heading="Giường phụ",locator="p2",evidence="Hai mức",
                         problem="unit",action="Đối chiếu",decision="REVIEW",refs=["test.pdf"])])

    def test_replay(self):
        self.assertEqual(ingest(self.db,self.x),1)
        self.assertEqual(ingest(self.db,self.x),0)
        self.assertEqual(len(list(search(self.db,"giuong phu"))),1)

    def test_retry(self):
        ingest(self.db,self.x)
        key=next(search(self.db,""))["key"]
        with self.assertRaises(ValueError):
            advance(self.db,key,key)
        self.assertEqual(advance(self.db,key),"CHECK_ANNEX")
        self.assertEqual(advance(self.db,key),"RETRY_ON_SOURCE_CHANGE")
        with self.assertRaises(ValueError):
            advance(self.db,key)
        self.x["cases"][0].update(decision="RECONCILED",evidence="p3 xác định đơn vị",locator="p3")
        ingest(self.db,self.x)
        self.assertEqual(advance(self.db,key,next(search(self.db,""))["key"]),"REPLAY_GUARD")
        self.assertEqual(len(list(search(self.db,""))),2)

    def test_atomic(self):
        self.x["cases"].append({"id":"missing"})
        with self.assertRaises(ValueError):
            ingest(self.db,self.x)
        self.assertEqual(list(search(self.db,"")),[])


if __name__=="__main__":
    unittest.main(verbosity=2)
