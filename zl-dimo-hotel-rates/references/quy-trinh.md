# Quy trình xử lý và nối với DIMO V3

## 1. Mục tiêu cho từng lô

Chốt việc tiếp nhận khi từng đơn vị đều có nơi lưu và bước xử lý. Tách số liệu tiếp nhận, số dòng được phê duyệt và số yêu cầu đủ dữ kiện chốt. Không dùng trạng thái một dòng để kết luận cho cả khách sạn. Xuất danh sách phần đủ căn cứ, phần chưa chứng minh và điều kiện mở lại. Giữ nguyên giá đang được duyệt trước đó nếu chưa có căn cứ thay thế, đồng thời kiểm lại thời hạn và xung đột trước khi dùng giá cũ.

**Ví dụ**. Nếu thiếu phí trẻ em, người lớn đi riêng vẫn được xét theo giá và điều kiện đầy đủ của mình. Trẻ có hai cách ngủ thì hiện hai phương án. Nếu chỉ tối thứ Bảy có tranh chấp cộng phí, bảo toàn các đêm khác và tạm tính riêng phần đã biết. Nếu nhận nhầm khách sạn hoặc thiếu cả phụ lục giá bắt buộc và chưa biết phạm vi, dừng kết luận cho phần có thể bị ảnh hưởng, tiếp tục các khách sạn độc lập.

## 2. Bằng chứng độc lập trước khi tổng hợp

- PDF có chữ cần kiểm số trang vật lý và đối chiếu vị trí ô. PDF scan, ảnh và hình trong Word cần đọc theo vùng, gồm tiêu đề, nét gạch, chú thích và chân trang. Với Word cũ đọc cả bảng, phần phụ lục và văn bản ngoài bảng. Excel cần kiểm sheet ẩn, ô gộp, công thức và số lưu sẵn. Không chạy macro. Khi khác nhau, lưu dấu vết cả hai cách đọc.
- Không bắt đầu kiểm sót bằng danh sách khoản AI đã tìm thấy. Kiểm kê tài liệu dự kiến theo hồ sơ, xác minh chữ ký tệp và SHA-256. Tạo danh sách độc lập các trang, sheet, hình, vùng và điều khoản. Từng vùng trỏ về bản ghi đầu ra, ngoại lệ có lý do hoặc vấn đề chờ xử lý. Rà cả khoản không có số tiền, điều kiện miễn và phí nằm ngoài phần có tiêu đề phụ thu.
- Phân biệt phí cộng, giá thay thế, đã bao gồm, giảm trừ, lựa chọn thay thế, phí chỉ phát sinh khi hủy hoặc sử dụng thêm. Khoản phần trăm phải có căn cứ, đơn vị, làm tròn nếu có và trần. Kiểm tra từng phòng, từng trẻ, tuổi, thứ tự trẻ, giường, số người, số bữa, kênh và điều kiện cộng dồn.
- Với nhiều bảng của cùng cơ sở, giữ tên gốc, ID từng nguồn và bảng ánh xạ sang hạng ngắn đã đối chiếu. Không gộp chỉ vì cùng diện tích. Phân biệt định mức giá với sức chứa tối đa. Thời hạn đặt, thời gian lưu trú, ngày loại trừ, thứ trong tuần và ngày lễ là các điều kiện riêng. Mỗi đêm từ nhận phòng tới trước trả phòng phải có căn cứ.

Các lệnh sau chạy tại thư mục skill với Python 3.10 trở lên. Đường dẫn tệp là tham số minh họa. Không có lệnh gửi qua mạng.

```sh
python3 -B scripts/test_offline.py
python3 -B scripts/audit.py gia-moi.csv
python3 -B scripts/audit.py --ledger references/ledger-example.json
python3 -B scripts/guard.py references/booking-example.json
```

Chế độ CSV chỉ báo các POLICY có số cần phân loại. Chế độ ledger đối chiếu danh sách vật lý `expected`, vùng `units` do lượt đọc khác cung cấp và `mapping`. Mỗi số theo thứ tự có một liên kết trường. `rule_check` ghi cách giữ ngoại lệ. `EXCLUDE` cần lý do. Danh sách `records` phải thuộc đúng khách sạn và phiên bản. Bộ dò chỉ rà cấu trúc và một số tín hiệu, chưa so ngữ nghĩa, chưa tự OCR, chưa xác minh số ở đích hoặc tự phát hiện trang chưa có trong kiểm kê. Kết quả trống không chứng minh đã đủ. Phải kiểm ngược từ đích về vùng gốc, đặc biệt khi giá có cùng chữ số.

## 3. Lô nhập không bị kẹt ở một dòng

| Trường hợp | Xử lý |
|---|---|
| Thiếu lựa chọn của khách nhưng đủ điều khoản | Lưu hết các lựa chọn. Không đánh dấu lỗi nguồn. Chỉ cần chọn khi báo giá cho yêu cầu có liên quan. |
| Khoản mới chưa rõ nhưng V3 biểu diễn được | Giữ ID, nguồn và lý do. Đặt `effective_state=BLOCKED` đúng khoản. Tạo `REVIEW_ITEM` có `related_records` trỏ đúng ID cần kiểm. `source_ref` là bằng chứng. Dùng `UNSPECIFIED` cho đơn vị chưa biết khi chuẩn cho phép. |
| Dòng giá, phí hoặc chính sách mới sai cấu trúc riêng | Giữ dòng nguyên trạng và lỗi trong gói phục hồi. Kiểm lại toàn bộ phần còn lại bằng parser V3. Chỉ tạo bản nháp chờ duyệt. Khi có đủ bằng chứng, bổ sung dòng chưa nhập cùng các tham chiếu không đổi. |
| Sai danh tính, sai tài liệu, kỳ áp dụng chung, tham chiếu treo hoặc trùng phạm vi | Xây lại nhóm phụ thuộc từ nguồn. Giữ nguyên phiếu liên quan, không xóa để ép qua. Kiểm tra các nguồn và khách sạn độc lập trước. |
| ID cũ có nội dung mới | Không gửi lại cùng ID khác nội dung. Đối chiếu biên nhận. Nếu là bản thay thế thực sự, tạo phiên bản mới có liên kết cũ, xử lý ngừng áp dụng bản cũ đúng quyền và thử lại trước khi mở. Không đổi ID hàng loạt. |

```sh
python3 -B scripts/prepare_v3.py gia-moi.csv issues.json nhap-thu.csv --imports /path/to/app/backend/imports
python3 -B scripts/partition.py gia-loi.csv phuc-hoi.json --imports /path/to/app/backend/imports
/path/to/venv/bin/python -B scripts/test_dimo_import.py /path/to/linux-production
```

Chỉ trỏ `--imports` và thư mục kiểm thử vào mã DIMO tin cậy. `issues.json` là mảng như `[{"hotel_ref":"hotel01","record_id":"charge01","reason":"Thiếu đơn vị giường phụ ở trang 3"}]`. Công cụ đầu xử lý dòng CHARGE mới, không chạy lại để sửa ID đã nhập. Công cụ sau chỉ tách dòng cuối không hợp lệ khi tệp một khách sạn có ID ổn định, còn giá và sau khi tách không hỏng tham chiếu. Phiếu WARNING hoặc INFO chỉ trỏ đến các dòng này phải đi cùng nhóm, giữ nguyên ID, nội dung, thứ tự và khôi phục cùng nhau. Phiếu trỏ sang phần còn lại hoặc có mức BLOCKER không tự tách. Không tự chia trường hợp dùng chung nguồn sai. Gói JSON lưu nguyên các cột của dòng lỗi, thứ tự, nguyên nhân và `draft_csv`. Gói phục hồi chưa có phạm vi đáng tin nên mặc định `ledger_complete=false`. Không gửi nguyên gói JSON qua V3.

Trên tích hợp có thẩm quyền, kiểm tra thử trước. `INVALID` và `CONFLICT` nghĩa là cả tệp chưa được ghi. `IMPORTED` không đồng nghĩa đã duyệt. `UNCHANGED` là gửi lại không thay đổi. Lưu mã lô, mã băm, ID, số mới, số trùng, số bị chặn, số chờ và lý do. Không tự xác nhận `verified`. DIMO chỉ cho phép khi đã kiểm tra và đủ quyền. Bản ghi BLOCKED đã nhập cần bổ sung theo phiên bản, khác với dòng chưa từng nhập. Theo dõi cả hai ở sổ riêng. Chạy kiểm thử nhập với cơ sở dữ liệu tạm của bộ test DIMO, tuyệt đối không dùng kết nối thật.

## 4. Chặn sai tổng đúng phạm vi

Đọc ví dụ `booking-example.json`. Đầu vào cho một phòng hoặc một cấu hình phòng đồng nhất. `nights` là từng đêm ở đã khai triển theo lịch địa phương. ID khách sạn, phòng, gói dùng chung một hệ mã đã chuẩn hóa. `issues` gồm tất cả vấn đề mở ảnh hưởng giá, cả khoản không hiện trong tập đã duyệt. Một vấn đề có thể chọn theo `hotel, room, plan, night, segment, market, meal, extra_bed, has_child`. Trong mỗi trường là một trong các giá trị liệt kê, giữa các trường phải cùng khớp. Không rõ chiều nào thì bỏ chiều đó để mở rộng phạm vi. Đừng tự thêm bộ chọn lạ. Nếu chưa xác định được tuổi hoặc số lượng cụ thể, giữ phạm vi rộng an toàn đến khi bộ máy chính hỗ trợ. Không dùng cùng lúc mã hạng gốc và mã hạng chuẩn.

- `ledger_complete` chỉ đúng khi kiểm kê đã đối chiếu đủ hoặc mọi khoảng trống đã được biểu diễn bằng vấn đề có phạm vi an toàn. `prices_complete` phải được tính từ giá, hiệu lực, điều kiện lưu trú và các đêm, không cho trình duyệt tự khai.
- `RECHECK` yêu cầu dựng lại đầu vào. `NO_FULL_RATE` nêu các đêm thiếu giá. `BASE_ONLY` chỉ cho xem các khoản có chứng cứ và nêu khoản chưa xác định. `CHECKABLE` nghĩa là qua bước kiểm tra phạm vi. Quyền duyệt, điều kiện khác, cách tính tiền và xác nhận còn phòng vẫn phải kiểm riêng.
- Với nhiều phòng, kiểm từng cấu hình rồi kiểm lại ràng buộc toàn đoàn. Chỉ chốt tổng khi tất cả qua kiểm tra. Đưa kiểm tra vào phía máy chủ cho mọi đường báo giá, xuất ảnh, sao chép và AI. Khi kho vấn đề hoặc phiên bản dữ liệu không đồng bộ, chỉ cho tham khảo phần có căn cứ. Trước khi DIMO đọc được kho vấn đề, giữ bản nháp ở trạng thái chờ duyệt đối với phần có rủi ro. Không giả định API chỉ trả giá đã duyệt sẽ tự bảo vệ trước phụ thu bị bỏ.
- Trên Sale, hiện giá áp dụng cho ngày đang hỏi, phần đã bao gồm, phí phát sinh, điều kiện và tổng. Cất giá hết hạn, tên dài, lịch toàn năm và tệp gốc vào phần mở rộng. Tổng chưa có căn cứ phải để trống kèm lý do. Không hiển thị giá 0 đồng.

## 5. Bộ nhớ và cập nhật kinh nghiệm

```sh
python3 -B scripts/memory.py search "giường phụ"
python3 -B scripts/memory.py record cases.json --sources /path/to/private-contracts
python3 -B scripts/memory.py queue
python3 -B scripts/memory.py advance MA_CONG_VIEC
python3 -B scripts/memory.py advance MA_CONG_VIEC --proof MA_BAN_GHI_MOI
```

Đặt `--db TEN_TEP` trước lệnh con nếu cần kho riêng. Mặc định ở `~/.local/share/zl-dimo-hotel-rates/experience.sqlite3`. Không gửi kho này kèm skill. Chỉ giữ chứng cứ cần thiết, bỏ liên hệ, mã truy cập và thông tin khách. Mẫu đầu vào là `{"version":"1","sources":{"doc.pdf":"<SHA-256 gồm 64 ký tự thường>"},"cases":[{"id":"H-A-01","refs":["doc.pdf"],"heading":"Phí kê giường","locator":"trang 3","problem":"unit","evidence":"Không nêu theo đêm hay lần","action":"Đọc phụ lục","decision":"REVIEW"}]}`. Khi có tệp gốc, luôn truyền `--sources` để kiểm tra mã băm.

Mỗi bản ghi được lưu theo nội dung, không ghi đè lịch sử. Chỉ chạy `advance` sau khi đã thực hiện bước đọc lại tương ứng. `REVIEW` và `RECHECK_SOURCE` chuyển sang đọc nguồn khác, kiểm phụ lục rồi đợi bằng chứng mới. `REACQUIRE` đợi tệp đúng quyền. `NEEDS_INPUT` hiện lựa chọn trên màn hình khách liên quan, không hỏi chủ hệ thống. `NO_RATE`, `CALCULABLE` và `EXCLUDE` là kết quả phân loại. Khi có bằng chứng bổ sung, ghi cùng id với bản sửa, lưu chứng cứ mới và dùng `RECONCILED`, `NO_RATE` hoặc `EXCLUDE` để đóng việc tương ứng. Lệnh đóng việc chỉ kiểm thứ tự phiên bản, mã ca và trạng thái, không thay thế đối chiếu nghiệp vụ. Chạy lại kiểm tra phạm vi và đối chiếu giá. Sổ không tự theo dõi thư mục hoặc gửi API. Agent hoặc bộ điều phối phải gọi từng bước.

Khi gặp dạng mới, thêm một ca dương và một ca đối chứng vào bộ kiểm thử trên bản làm việc. Ghi rõ cái gì quan sát được, quyết định cho đúng phạm vi, điều kiện thay đổi quyết định và kết quả thử lại. Chỉ chuyển kiến thức đã bỏ dữ liệu nhạy cảm vào gói dùng chung.
