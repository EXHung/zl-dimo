"""Synthetic fixtures only. Run locally with python3 -B scripts/test_cancellation.py."""
import hashlib
import unittest
from cancellation import extract, audit_scope, spans, interval, verify

source = b"synthetic rate sheet"
sha = hashlib.sha256(source).hexdigest()
ref = dict(source_id='sheet', sha256=sha, page=2, table=1, plan='base')
records = [('RATE_PLAN','base',{'source_ref':'sheet'}),
           ('SOURCE_DOCUMENT','sheet',dict(sha256=sha, inclusion='IMPORTABLE', page_count=3))]
matrix = [
    ['SỐLƯỢNG','NGÀY THƯỜNG','LỄ TẾT','CHI PHÍ PHẠT HỦY'],
    ['Từ 1 – 5 phòng','> 8 ngày','> 12 ngày','Không tính phí'],
    [None,'4 - 8 ngày','6 - 12 ngày','50% tổng tiền phòng'],
    [None,'Trong vòng 4 ngày','Trong vòng 6 ngày','100% tổng tiền phòng'],
    ['Trên 5 phòng','> 25 ngày','> 41 ngày','Không tính phí'],
    [None,'11 24 ngày\n–','21 – 40 ngày','50% tổng tiền phòng'],
    [None,'Trong vòng 10 ngày','Trong vòng 20 ngày','100% tổng tiền phòng']]
tables = [dict(page=2, table=1, matrix=matrix)]


class Check(unittest.TestCase):
    def setUp(self):
        self.rows,_ = extract(matrix,ref)

    def test_scopes(self):
        d = audit_scope(records,source,'base',tables,self.rows)
        self.assertEqual(d['cells'],12)
        self.assertEqual([x['rooms'] for x in d['bands']],[(1,5),(1,5),(6,None),(6,None)])
        self.assertEqual([(i['lo'],i['reason']) for band in d['bands'] for i in band['intervals'] if i['reason']],
                         [(4,'OVERLAP'),(6,'OVERLAP'),(25,'GAP'),(41,'GAP')])

    def test_boundary_neighbors(self):
        parts=spans(self.rows[0:6:2])
        for n,fee in [(0,100),(3,100),(4,None),(5,50),(8,50),(9,0),(100,0)]:
            found=[p['percent'] for p in parts if p['lo']<=n and (p['hi'] is None or n<=p['hi'])]
            self.assertEqual(found,[fee])
        self.assertEqual(interval('< 4 ngày'),[0,3])
        self.assertEqual(interval('> 4 ngày'),[5,None])

    def test_omissions_and_duplicates(self):
        for i in range(len(self.rows)):
            for bad in [self.rows[:i]+self.rows[i+1:],self.rows+[self.rows[i]]]:
                with self.assertRaises(ValueError):
                    verify(self.rows,bad)

    def test_scope_and_basis(self):
        for key,value in dict(sha256='f'*64,plan='promo',scope='Mùa cao điểm',unit='HOUR',event='NO_SHOW',
                              basis='FULL_BOOKING',rooms=[0,5],percent=99,page=1,row=99,column=99).items():
            with self.assertRaises(ValueError):
                verify(self.rows,[dict(self.rows[0],**{key:value})]+self.rows[1:])
        with self.assertRaises(ValueError):
            spans(self.rows)

    def test_no_inheritance(self):
        for doc,blob,plan in [(records,b'other', 'base'),(records,source,'promo'),
                (records[:1]+[('SOURCE_DOCUMENT','sheet',dict(sha256=sha,inclusion='EXCLUDED_OTHER'))],source,'base')]:
            with self.assertRaises(ValueError):
                audit_scope(doc,blob,plan,tables,self.rows)

    def test_unknowns(self):
        for text in ['Trước COD','Trước 46 giờ','2 đêm','từ 5','10-9 ngày','4 ngày','trước 5 ngày làm việc']:
            with self.assertRaises(ValueError):
                interval(text)
        for bad in [matrix[:-3],matrix[:-1],matrix[1:],matrix[:1]+[["Số phòng"]]]:
            with self.assertRaises(ValueError):
                extract(bad,ref)


if __name__ == '__main__':
    unittest.main()
