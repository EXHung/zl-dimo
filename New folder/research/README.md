# Nghiên cứu chuẩn hóa hợp đồng khách sạn

Đọc trước [skill nghiệp vụ](../../zl-dimo-hotel-rates/SKILL.md) và [quy trình](../../zl-dimo-hotel-rates/references/quy-trinh.md). Thư mục này lưu công cụ đọc nguồn và bằng chứng cho quá trình nghiên cứu ngoại tuyến. Giao diện Sale nằm ở thư mục trên.

## Chạy lại trên Windows

Mở PowerShell ở thư mục dự án. Dùng Node và Python sẵn có của dự án. Đọc XLSX bằng openpyxl ở chế độ đọc, PDF bằng PDF.js, DOCX bằng XML. OCR sử dụng mô hình tiếng Việt và tiếng Anh đã cài cục bộ. Dữ liệu đã tải đi qua MCP nội bộ, kiểm SHA-256 trước mỗi lần đọc. Không mở macro, liên kết ngoài hoặc công thức bằng Excel.

```powershell
$manifest = Join-Path $env:USERPROFILE 'DIMO-Hop-dong\danh-muc-1797650496234318100.jsonl'
node './New folder/research/analyze.mjs' --manifest $manifest --out './New folder/.local'
```

Thư mục `.local` chứa dữ liệu nội bộ và bị loại khỏi Git. Giữ bằng chứng ở đây để kiểm tra trên bản gốc có quyền tương ứng. Thư mục `dist` thuộc bản Sale đã triển khai trước.

Chạy lại một mẫu khi đổi quy tắc. Truyền `--only` nhiều lần, dùng SHA-256 đầy đủ là tốt nhất. Đặt đầu ra thử dưới thư mục riêng có tên `.local` trong đường dẫn để giữ báo cáo cả lô. Lập chỉ mục chính dùng văn bản và các vùng hình học. `--ocr` đọc ảnh và các trang PDF có ít chữ hoặc nhiều lỗi ký tự. Các chỉ mục bổ sung của lô, nếu có, nằm ở `.local/images/index.json` và `.local/sparse-pdf/index.json`.

Muốn xem tiêu đề hoặc chú thích nằm ngoài các dòng có tín hiệu, dùng `node './New folder/research/inspect.mjs' --manifest $manifest --sha $sha256 --part p2 --start 1 --count 30`. Phần nguồn là `p2` cho PDF, tên sheet chính xác cho XLSX, `document` cho thân DOCX hoặc `image` với `--ocr` cho ảnh. Lệnh chỉ đọc qua MCP và giữ vị trí cả những dòng đã lọc. Chỉ lấy vùng cần đối chiếu.

## Cách thực hiện cho hợp đồng mới

1. **Khóa danh mục và phiên bản.** Giữ mã khách sạn, tên hiển thị, tên tệp, SHA-256, ngày nhận, nguồn, người xử lý và tình trạng nhập. Gộp lúc đọc theo mã băm, giữ mọi liên kết cơ sở. Kiểm danh tính ngay trong nội dung nếu một tệp có nhiều cơ sở hoặc tên trong tệp khác danh mục. Ghi riêng phụ lục, thực đơn, thông báo đóng bán, giá công bố và ưu đãi.
2. **Kiểm kê vật lý.** PDF giữ số trang, tọa độ cột, hình và chú thích. Word giữ vị trí phần, bảng, hàng, ô, ô gộp và hình nhúng. Excel giữ sheet kể cả ẩn, từng ô, vùng gộp và kết quả công thức đã lưu. Ảnh mở theo vùng ở độ phân giải đủ thấy dấu câu. Thiếu công cụ đọc Word cũ hoặc tài liệu nguồn thì ghi hàng chờ cụ thể. Khi bố cục phức tạp, dùng ảnh kết xuất để đối chiếu tiêu đề hàng và cột. Tín hiệu OCR không xác nhận chữ hoặc số.
3. **Giữ nguyên nghĩa.** Dùng một dòng cho một giá, khoản, chính sách hoặc ngoại lệ. Gắn tệp, trang/ô, ngày đặt, đêm ở, thứ, thị trường, kênh, đoàn, công suất, tuổi, đơn vị, thuế, gói và điều kiện áp dụng. Hủy, cọc, nhận sớm, trả muộn, bữa, giường và giá thay thế có cơ sở tính riêng. Ghi rõ miễn, đã gồm, tùy chọn, bắt buộc hoặc chưa xác định. Giữ cùng một giá nhiều lần nếu khác cột, điều kiện hoặc phiên bản.
4. **Đọc ngược bằng phương pháp khác.** Lập danh mục vùng độc lập trước khi mở đáp án lượt đầu. Khớp từng lần xuất hiện của số theo cột, kể cả hai số bằng nhau. Đối chiếu ảnh kết xuất hoặc bản thứ hai cùng mã băm, chú thích và các câu miễn không có số. Kiểm ngược từng dòng đề xuất về đúng vùng nguồn. Phần không dùng phải có lý do. Một khoản chưa chắc chắn cần giữ lại để xem, đúng phạm vi có thể bị ảnh hưởng. Chạy bộ rà `audit.py` trên ledger độc lập, kể cả vùng không có giá.
5. **Thử mốc thực.** Kiểm trước, đúng và sau ngày hiệu lực, ngày loại, 7/8 phòng, tuổi biên, đơn vị, cách ngủ, có/không bữa, thay thế và cộng thêm. Thử báo giá có nhiều đêm. Ngày trả phòng không phải đêm tính tiền. Dừng tổng nếu thiếu đêm hoặc khoản bắt buộc. So sự khác nhau giữa các version và thử cả tệp không có cảnh báo.
6. **Xuất và kiểm cấu trúc tại máy.** Mỗi mẫu V3 một cơ sở và đủ tham chiếu. Điền `null` cho trường không có bằng chứng, không gán 0. Nếu một đơn vị hoặc điều kiện chưa biểu diễn được, giữ ở bản nghiên cứu và khóa giá có liên quan. Chạy validator V3 và `guard.py` với dữ liệu có cả các mục đang chờ. Chỉ chuyển cho tích hợp sau khi kết thúc đối chiếu và có phê duyệt cần thiết.

## Tệp đầu ra

`verifyPilot` kiểm cả số thứ tự trong ô và cách ghi tiền. Dữ liệu dùng chung nhiều cơ sở muốn đạt `EVIDENCE_MATCH` cần mốc `identity` tại dòng hoặc tên sheet chứa đúng tên cơ sở. Nếu nguồn dùng tên khác, giữ `REVIEW` để kiểm chứng. Chứng cứ từ sheet ẩn, sheet chưa rõ trạng thái hoặc ô công thức chưa kiểm lại cũng giữ `REVIEW` cùng lý do. Không xóa dấu công thức khỏi chỉ mục để vượt kiểm tra. Khi có hai mức, trỏ `value` vào đúng một mức, dùng `scope` cho tiêu đề kiểm chứng phạm vi. Bản nháp V3 tự chạy kiểm tra nguồn trước khi xuất và giữ giá ở trạng thái chờ duyệt.

| Tệp cục bộ | Nội dung |
|---|---|
| `.local/index.json` | Nguồn theo SHA-256, cơ sở, kiểm kê vật lý, dấu hiệu và vị trí |
| `.local/pilot.json` | Các khoản mẫu có `anchors`, phạm vi, trạng thái và lý do cần xác nhận |
| `.local/ledger-december.json` | Kiểm kê độc lập của một vùng bảng để chạy bộ đối chiếu ngược |
| `.local/ket-qua-mau.json` | Kết quả đối chiếu cột và thử giá theo đêm |
| `.local/v3-thu-72.csv` | V3 thử cho một chương trình, giữ BLOCKED cho hai dòng giá |
| `.local/experience.sqlite3` | Sổ tình huống nội bộ của lô, nếu đã ghi bằng công cụ skill |

`EVIDENCE_MATCH` chỉ áp dụng cho phép thử đã kiểm được các vị trí, số tiền và phạm vi được mô tả trong dòng. `REVIEW` giữ một khoản quan sát được đang thiếu căn cứ. Kết quả thử theo đêm giữ riêng phần có giá và căn cứ còn thiếu. Tài liệu nguồn có thể chứa giá hết hạn, xem theo kỳ tại thời điểm thử và theo từng tình huống.

## Kiểm thử

```powershell
node --test './New folder/research/test.mjs'
python -B -X utf8 zl-dimo-hotel-rates/scripts/test_offline.py
python -B -X utf8 zl-dimo-hotel-rates/scripts/test_cancellation.py
python -B -X utf8 zl-dimo-hotel-rates/scripts/audit.py --ledger './New folder/.local/ledger-december.json'
python -B -X utf8 zl-dimo-hotel-rates/scripts/audit.py './New folder/.local/v3-thu-72.csv'
```

Để tái đo độ chính xác, chia theo họ mẫu, phiên bản và mã băm, giữ cùng họ một tập. Lấy mẫu cả trang trắng có xác minh, hồ sơ không có tín hiệu, ảnh và phụ lục. Hai người đọc độc lập, xử lý bất đồng trước khi đo. Báo riêng độ đúng ô, phạm vi, ngoại lệ, số hồ sơ chưa đọc được và số tình huống bỏ hoặc tính thừa khoản bắt buộc. Kết quả trên một bảng minh họa không đủ để công nhận độ đúng cả lô.
