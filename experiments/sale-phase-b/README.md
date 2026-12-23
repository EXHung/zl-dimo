# Pha B · Đối chiếu ngoại tuyến

Thư mục thử nghiệm dùng kho cục bộ đã được phép để đối chiếu hai chiều. Không đăng ký công cụ vào máy chủ vận hành. Không gọi nơi nhận, không nhận lô xử lý, không ghi bảng, không mở trình thu thập. Giữ báo cáo, ánh xạ họ mẫu, kết quả của người đọc và dữ liệu thật ngoài kho mã.

## Kiểm thử dữ liệu giả

```powershell
node --test experiments/sale-phase-b/audit.test.mjs
node --test experiments/sale-phase-b/check-revision.test.mjs
node --test experiments/sale-phase-b/legacy-doc.test.mjs tests/rate-scope.test.mjs
```

Bộ thử bao phủ tách số tiền, bản trùng, đối chiếu trang và kỳ, nhiều mức cùng đoạn, phiếu trống, bảo vệ ô CSV và phân nhóm. Không cần mở kho thật cho lệnh trên.

## Kiểm các khoảng bên trong kỳ

`calendar.mjs` kiểm từng ngày UTC theo nguồn và cơ sở trong một bản chiếu. Mỗi nhóm giữ riêng bảng, hạng, cấu hình, gói, kỳ đặt, thị trường, nhóm khách, mốc phòng và đêm tối thiểu. Đọc `calendar.checks[].ids` cùng `runs`. Các khoảng liên tiếp cùng cảnh báo được gộp. Một khoảng có thể lặp ở các hạng khác nhau.

- `CHECK_GAP` cần đối chiếu lịch đóng hoặc đêm loại trừ. `OUTSIDE` là ngày ra ngoài biên đã lưu. Không lấy giá từ bảng khác để điền.
- `OVERLAP` đòi hỏi xem cả trạng thái từng dòng và điều kiện quyết định giá. `HELD` đánh dấu dòng chưa dùng được. `HOLIDAY_ONLY` có giá lễ ở khoảng trống, vẫn phải kiểm đúng sự kiện.
- `CHECK_PRIORITY` có cả giá thường và giá lễ, cần xác minh cách thay thế. `CHECK_HOLIDAY` và `HELD_HOLIDAY` có giá lễ bị giữ. Không dùng giá thường làm phương án mặc định.
- `unresolved` tách nhóm có dòng chưa đủ mốc ngày, kỳ quá dài để kiểm, thiếu thứ hoặc thứ không hợp lệ. Chưa kiểm được khác với không có lỗi. So cả `planRef`, `bookingWindow`, `termsHash` từ hai bản cùng phiên bản. Bản cũ thiếu trường sẽ không so được trường đó.

Với Word nhị phân không đọc được, bộ dự phòng chỉ xử lý cấu trúc đơn giản đủ byte trong từng luồng. Nó so văn bản từ hai bản đệm tạm và thứ tự, số lần xuất hiện tiền với văn bản gốc. `legacyRecovery.layoutVerified=false` yêu cầu xác minh bố cục độc lập. Không thêm đệm vào tệp nguồn. Nội dung được xem thủ công phải gắn mã băm và mã cơ sở trong báo cáo riêng.

## Khi được phép đọc hợp đồng thật

### Lô tải về từ DIMO

Đọc [chuẩn Sale](../../docs/SALE_RATES.md). Chọn đúng danh mục của lần tải đã hoàn tất. Dùng [bộ đọc cục bộ](../../New%20folder/research/README.md) lập chỉ mục trước. Đặt chỉ mục của ảnh và PDF cần OCR trong `images` và `sparse-pdf` bên dưới cùng thư mục dữ liệu riêng. Lệnh sau dùng biến `$manifest` trỏ tới danh mục JSONL đã được phép.

```powershell
node experiments/sale-phase-b/downloaded-review.mjs --manifest $manifest --evidence './New folder/.local' --save
```

Bỏ `--save` nếu chỉ cần thống kê. Lệnh kiểm lại mã băm chỉ mục và các bản gốc qua MCP nội bộ. Chỉ mục phải khớp cả danh mục và liên kết khách sạn. Bản ghi `review-*.json` mang mã băm theo nội dung, dùng lại khi không thay đổi. Đọc `documents[].positions` theo vị trí, lớp chữ hoặc OCR và thứ tự con số. Không cộng các lớp với nhau. Đọc `grid` theo đường dẫn tiêu đề đến ô Word, kiểm cả ô gộp, ô trống và hạng nằm ngang. `ROOM_CELL` mới là ô cần kiểm, chưa xác định giá bán. `PUBLIC` dành cho đối chiếu và `EXTRA` cần xác định dịch vụ. Antiword nếu có chỉ cung cấp dòng chữ cho tệp Word cũ, cần xem bố cục trước khi ghép cột.

`MEAL_THRESHOLD` báo hai mốc phòng khác nhau trong cùng điều kiện ăn đoàn song ngữ. `ROOM_GAP` và `CANCEL_GAP` tách mốc bỏ trống giữa hai nhóm. Kiểm phần tiếp theo và phụ lục trước khi kết luận. Tệp `NEEDS_READER` chưa có tín hiệu đủ để lập chỉ mục, `SOURCE_RECHECK` cần kiểm lại tệp và mã băm. Cả hai đều chưa thể kết luận không có giá.

Trong Word, kiểm `gridReviews` và `gridGaps` trước khi chuẩn hóa. Các ô gộp chỉ được đếm một lần. Dùng `gridGaps[].guide` để tìm tiêu đề, vị trí và các số trong cùng ô. Kiểm riêng `ROOM_TIER` (các bậc số phòng), `MINIMUM_RATE` (giá sàn), `ROH`, giá công bố, bữa bắt buộc và những gợi ý chưa phân loại. Một khoảng gồm hai giá hoặc hai phiên bản ngôn ngữ có thể xuất hiện trong cùng ô. Không chuyển gợi ý thành giá đã duyệt. Không tính gộp vị trí ngoài lưới vào số ô giá.

### Kho ZL-DIMO đã lưu bảng giá

Dùng môi trường Node hiện có của dự án có SQLite và `mkdtempDisposableSync`, Python 3 cùng Tesseract cục bộ có tiếng Việt và tiếng Anh. Xác nhận đúng kho, quyền xử lý và phạm vi tệp trước khi chạy. Các lệnh in thống kê có thể chứa định danh tài liệu nội bộ.

```powershell
node experiments/sale-phase-b/audit-mcp.mjs --local-audit
node experiments/sale-phase-b/audit.mjs --local-audit --report
```

Lệnh đầu chỉ kiểm kê. Lệnh sau tạo `audit.json` trong thư mục riêng mới bên dưới khu vực báo cáo của kho live. Bỏ `--report` nếu chỉ cần thống kê. Không lưu bản gốc hoặc CSV xuất thử trong báo cáo máy. Báo cáo chứa giá và mã tham chiếu nội bộ, cần giữ riêng. Các nhận xét đối chiếu thủ công, gán họ mẫu và phiếu đánh giá của từng lần rà soát được quản lý riêng bên ngoài dự án.

- `audit-mcp.mjs` dùng MCP trong bộ nhớ, giao dịch SQLite chỉ đọc, kiểm quyền nguồn, mã băm, kích thước và vị trí tệp. Tạo bản chiếu theo cơ sở và mã băm qua bộ xuất V3 cục bộ. Bản chiếu dùng mã đích thay thế nếu thiếu liên kết sẽ có cờ riêng.
- `originals.mjs` và `word.py` đọc PDF theo trang, DOCX theo phần tử và hàng, OCR ảnh cùng các trang PDF ít chữ hoặc lỗi. Không suy số trang Word từ văn bản. Tệp tạm phục vụ OCR nằm trong thư mục tạm riêng và được dọn sau khi đọc.
- `audit.mjs` chốt chỉ mục bằng SHA-256 trước khi yêu cầu bản chiếu. Đối chiếu dòng, trang, trích dẫn, kỳ, số và loại điều kiện. Trường `originalRange` là kỳ của dòng **đã lưu**. Kiểm bản gốc riêng trước khi kết luận. Một số trùng nhau, một điều khoản khác cùng từ khóa, tiêu đề gộp, phụ lục, ảnh trên trang nhiều chữ hoặc OCR sai có thể làm lọt lỗi. Sàng lọc theo tên, nhãn và liên kết có thể bỏ qua tệp khác.
- `review.mjs` có các hàm thuần để tạo hai phiếu độc lập theo trang hoặc tệp, kiểm phân nhóm theo họ đã gán và xác định đối chứng không có tín hiệu sơ bộ. Giữ các phiên bản liên quan cùng họ. Thay đổi mẫu cần kiểm tra và khóa lại các nhóm. Người đọc chỉ xem bản gốc được phép và phiếu riêng.

## Chứng cứ và giới hạn

So sánh hai lần chạy trên cùng nguồn, bằng đường dẫn cục bộ tới hai tệp JSON.

```powershell
node experiments/sale-phase-b/check-revision.mjs $before $after
```

Lệnh kiểm mã băm của danh mục và phần đọc nguồn, sau đó so theo mã băm tệp, cơ sở, loại và mã dòng. Mã thoát 1 khi có thay đổi cần phân xử, kể cả bổ sung tuổi còn thiếu. Đối chiếu các trường thay đổi với đúng trích dẫn trước khi chấp nhận. Chỉ so trực tiếp được các trường đã ghi ở mốc cũ. Báo cáo hiển thị 30 thay đổi đầu tiên, hàm `compareRevision` trả đầy đủ `alerts` và `held`. Một dòng chuyển sang chặn vẫn phải kiểm lý do. Không tự mở khóa theo báo cáo.

Tệp mới vào kho sau mốc cũ không chặn phép so khi nguồn đã đọc không đổi, mọi tệp cũ giữ nguyên và tệp mới chưa gắn khách sạn. Lệnh in riêng các tệp này. Tệp cũ bị sửa hoặc mất vẫn dừng phép so.

`CHECK_PAGE_AMOUNT` chỉ xét PDF có trang. `amountPages` gợi ý nơi có cùng số, không tự sửa chứng cứ. `NO_EXACT_TOKEN` có thể do OCR hoặc dấu phân cách. `CHECK_BOUNDARIES` có thể là tách kỳ để trừ đêm lễ. Khi có `needsEvidence`, kiểm trước khi dùng cho Sale kể cả với dòng `CANDIDATE`. Trạng thái duyệt không được suy từ việc đọc đúng số tiền.

Sau khi sửa V3, `pending` trong báo cáo giữ từng ô số tiền theo thứ tự cột tiền trên dòng nguồn cho bảng chưa nối và vùng HB phát hiện được. Phải so lại tiêu đề, hạng, hiệu lực và phạm vi. Vị trí cột tiền chưa xác nhận cách ghép với các tiêu đề nhiều tầng. Không dùng trực tiếp để nhập bảng. So sánh các lần chạy theo SHA-256, cơ sở và ID dòng. Kiểm tra trường số đêm, thị trường, phân khúc, các khoảng ngày và trạng thái chặn. Giữ riêng các mức thay thế hoặc chưa có đơn vị mỗi bữa. Số dòng tăng do tách khoản cần được kiểm theo nguồn.

Đã chạy thử trên kho được phép, kiểm tra lại hàm băm bản xuất, các dòng giá và phụ thu, đối chứng và phiếu trống. Chi tiết kèm bằng chứng lưu tại máy trong thư mục báo cáo riêng. Kiểm tra máy không thay thế hai người đọc độc lập. Cần phân xử, khóa đáp án và đo trên tập chưa dùng để điều chỉnh trước khi kết luận độ chính xác. Chưa nghiệm thu pha B hoặc chuyển sang nhập thử.
