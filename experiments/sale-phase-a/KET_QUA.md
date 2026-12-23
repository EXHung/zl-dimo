# Kết quả pha A • Tra giá khách sạn cho Sale

**Đã dừng ở thử nghiệm ngoại tuyến ngày 18/12/2026.** Tám ca Sale khớp kỳ vọng. Cả hai ca tạm tính vẫn yêu cầu xác minh. Chưa có giá, tổng tiền, tình trạng phòng hoặc giao diện nào được duyệt.

## Phạm vi

Nguồn là bản đang làm việc của `price-validity-labels` tại `ce7d5d9`, gói 0.1.0. [Sơ đồ và ánh xạ trước khi viết mã](README.md) ghi rõ phần nào xuất được qua V3. Toàn bộ phần mới nằm trong `experiments/sale-phase-a/`. Không thay đổi bộ thu thập, trình xuất hiện hành, giao diện, parser, enum, schema, ROADMAP đang sửa dở hay các tệp cũ của người dùng.

Dùng Node 24.14.1 và Python 3.10.11 cùng thư viện có sẵn. Không cài lại, không đọc tài khoản hoặc dữ liệu thật, không mở trình duyệt, gọi dịch vụ bên ngoài, gửi xem trước, đồng bộ, đẩy mã hoặc triển khai. Kho SQLite giả nằm trong thư mục tạm của hệ điều hành, được đóng và dọn sau mỗi lần chạy. Không dùng công cụ MCP cho dữ liệu vận hành.

## Tám yêu cầu lưu trú

Đơn vị là đồng. Khoảng lưu trú gồm ngày nhận, loại ngày trả. Cột nguồn ghi ô Word theo bảng, hàng và cột, rồi tới ô trên tab Meals của Excel. `P2` trong Word là đoạn thứ hai, ghi ăn sáng, thuế và phí phục vụ.

| Ca năm 2027 | Kỳ vọng | Thực tế | Kết quả, căn cứ và giới hạn |
|---|---:|---:|---|
| 01 · 15–17/06, BB, trẻ 8 | 3.920.000 | 3.920.000 | Đạt. Phòng 3.560.000 và trẻ 360.000, đã gồm sáng. T1!F3, B3. |
| 02 · 31/05–02/06, BB | 3.320.000 | 3.320.000 | Đạt. Hai đêm 1.540.000 và 1.780.000. T1!F2, T1!F3. |
| 03 · 15–17/06, trẻ 4 | 3.560.000 | 3.560.000 | Đạt. Miễn phí ngủ chung theo tuổi. T1!F3, A5. |
| 04 · 24–26/12, HB, trẻ 8 | 4.780.000 | 4.780.000 | Đạt. Phòng 4.160.000, trẻ 620.000, bữa tối đã gồm. T1!F4, C4, C3, A7–A9, A11. |
| 05 · 30/12–01/01/2028 | 3.080.000 | 3.080.000 | Đạt ở mức **tạm tính**. T1!F4, A10. Chỉ soạn yêu cầu hỏi đơn vị, mức tiền và đối tượng của bữa 31/12. |
| 06 · B, 15–17/06 | 3.080.000 | 3.080.000 | Đạt ở mức **tạm tính**. T1!F6 và ANNEX_B. Xin đủ trang 3, kiểm lại bảng ảnh. Chưa kết luận miễn phụ thu. |
| 07 · 24–26/12, BB, trẻ 8 | 4.490.000 | 4.490.000 | Đạt trong mô phỏng. Phòng 3.080.000, trẻ 360.000, cộng một lần 2 × 420.000 + 210.000. T1!F4, B3, A7–A9. |
| 08 · 30–31/12 | 1.540.000 | 1.540.000 | Đạt. T1!F4, không ở đêm 31/12 nên A10 không kích hoạt. |

Ca 05 và 06 giữ số tiền chưa xác định bằng `null` và hành động `REQUEST_CHECK_ONLY`. Các ca khác mang `SIMULATION_ONLY`. Ca 07 sử dụng đơn vị người/sự kiện có trong nguồn và JSON, còn cả hai dòng tiền bữa tối trong V3 vẫn bị chặn. Không dùng kết quả này để tự cộng tại cả ZL-DIMO lẫn DIMO.

## Tệp bàn giao và chứng cứ

Thư mục [kết quả tổng hợp](reports/synthetic-cjOXLW/) được Git bỏ qua. Chạy lại với `--write` tạo thư mục mới, không ghi đè lần này.

- Sổ nhận được khai báo độc lập trong `intake.mjs`. [RATES.docx](reports/synthetic-cjOXLW/RATES.docx) dùng chung hai cơ sở. [MEALS.xlsx](reports/synthetic-cjOXLW/MEALS.xlsx) là phụ lục A. [ANNEX_B.pdf](reports/synthetic-cjOXLW/ANNEX_B.pdf) là phụ lục B bị thiếu trang. [RACK.csv](reports/synthetic-cjOXLW/RACK.csv) bị loại vì là giá công bố. Mục RETRY ghi lỗi tải và để trống hash. Không tạo tệp giả rỗng để lấp chỗ thiếu.
- [CSV trước](reports/synthetic-cjOXLW/before.csv) có 24 bản ghi do trình xuất hiện hành tạo từ riêng bảng phòng Word. [CSV sau](reports/synthetic-cjOXLW/after.csv) có 46 bản ghi sau khi lớp thử thêm hai phụ lục, các kỳ sự kiện và vị trí theo cấu trúc. Đây là phép so sánh có chủ đích giữa hai phạm vi đầu vào. Không suy từ đó rằng trình xuất thực tế luôn bỏ hai phụ lục.
- [Đối chiếu JSON](reports/synthetic-cjOXLW/review.json) gồm sổ nhận, hash tệp, hash CSV, phiên bản, bản đồ 82 vùng, 22 dấu vết, liên kết xuôi ngược và vấn đề. `map.physicalPages` để null cho Word và Excel. Trong CSV thử, `page_count` ở hai định dạng này đếm phần thân và số tab theo quy ước thử, có chú thích. Chỉ PDF dùng số trang vật lý. Cần DIMO chốt cách nhận các vị trí logic.
- [Khác biệt](reports/synthetic-cjOXLW/differences.json) cho biết từng vị trí trước và sau. [Kết quả máy đọc](reports/synthetic-cjOXLW/results.json) lưu từng đêm, phép cộng, nguồn, ca cài lỗi, SHA-256 bộ đọc và kết quả parser. Mỗi lần kiểm tra lại `current()` đối chiếu dữ liệu đang có với hash đã lưu, không tái dùng báo cáo khi thay CSV, tệp, sổ, phiên bản hoặc bản đồ.
- Đã đọc lại bốn tệp nguồn và hai CSV từ đĩa để so hash. Đã đối chiếu đủ 46 mã khách sạn, mã bản ghi và loại ở từng số dòng với `reverse`. SHA-256 của CSV sau là `f4d6ff415da1430e9f81eee373715ea6481d4a8c6faf3e974085bce739161282`.

## Cách kiểm tra và vấn đề tìm thấy

`fixtures.py` tạo Word và Excel tối giản. `intake.mjs` tạo PDF và sổ trước khi đọc. `pass-b.mjs` cùng `blind.py` nhận bản gốc, không nhận bản tóm tắt hay kết quả A. Lượt B đọc XML của Word và Excel, kể cả tiêu đề, chú thích, chân trang, hàng/cột và tab ẩn, ô gộp, công thức, định dạng phần trăm. Lượt B kết xuất ảnh từng trang PDF, chạy Tesseract tiếng Anh cục bộ cho mẫu này và đối chiếu số với lớp chữ. Kết quả được tuần tự hóa trước khi mở kho giả ở A.

`pass-a.mjs` đưa Word qua `importSupplierMail → claimMailFiles → readMailFile → saveRateSheet → exportHotelsV3Csv`. Đọc phụ lục bằng `extractDocumentText`. Bộ tách theo mẫu trong thư mục thử tạo các dòng bổ sung bằng trường V3 hiện có, không thay đổi trình xuất chính. `review.mjs` ghép theo cơ sở, tài liệu, phiên bản, vị trí, loại và phạm vi rồi kiểm tra chiều ngược cho cả dòng dùng chung. `simulate.mjs` chỉ tính thử trên các dấu vết đã đối chiếu. `scenarios.json` giữ kỳ vọng riêng, `checks.mjs` cài lỗi và `phase-a.test.mjs` kiểm tra hồi quy. `run.mjs` điều phối và xuất tệp.

| Quan sát | Trước | Sau và ảnh hưởng |
|---|---|---|
| Căn cứ của 6 giá phòng và 2 chính sách thuế | Đúng chữ nhưng mặc định p1, không xác định đúng ô | Đã nối T1!F2–F7 và P2 theo cơ sở. Không ghép theo số tiền giống nhau ở cột trực tiếp. |
| 14 dấu vết phụ lục A | Thiếu khi chỉ đưa bảng phòng vào lượt A | 9 dấu vết thêm vào diện thử, 5 dòng giữ BLOCKED. Tổng cả hai tài liệu là 17 dấu vết dùng thử và 5 dấu vết chặn. |
| Bữa sáng mua thêm, hai mức bữa tối, trả trễ | Có nguy cơ cộng trùng, nhân số đêm hoặc bỏ miễn | 4 dòng biết tiền nhưng V3 thiếu đơn vị chính xác. Dùng UNSPECIFIED và BLOCKED, giữ điều kiện riêng tại A6, A7, A8, A12 và ngoại lệ A9, A13. |
| Bữa đêm 31/12 | Thiếu căn cứ | Dòng chặn thứ 5 ở A10 thiếu cả tiền và đơn vị. Không gán bằng 0. |
| Phụ lục B | Thiếu SOURCE_DOCUMENT ở bản chỉ xuất phòng | PDF có 2 trang so với 3 trang trong sổ. Trang 1 có lớp chữ, trang 2 chỉ có ảnh. OCR đọc “TABLE 2/3” và “SEE PAGE 3”. Cảnh báo gồm lệch số trang, hai phần bảng cần đọc tiếp, thiếu trang 3 và lần tải bổ sung thất bại. |

Lần đầu, cả hai parser phát hiện thiếu `penalty_basis` ở bốn chính sách. Đã dùng `NOT_STATED`. Bộ kiểm tra lúc đầu cũng nhầm một dòng mất hẳn với số tiền còn sót trong chữ do có cùng 180.000 ở vai trò khác. Đã yêu cầu đúng ngữ cảnh hàng và giữ ca hồi quy.

## Kết quả kiểm thử và chạy lại

**60/60 bài mới đạt** gồm 8 ca Sale, 49 phép thử bổ sung và 3 bài về nguồn, tính toàn vẹn, PDF khi mất OCR. **28/28 bài chọn từ kho đạt**. Cả CSV trước và sau có 0 lỗi, 0 cảnh báo JS và 0 lỗi trong `vendor/dimo/hotel_contract_v3.py`. Đây là bản parser ở kho, chưa thử máy chủ nhận. Không chạy toàn bộ npm test, bài trình duyệt hay Codex smoke vì pha này giới hạn ở các ca mẫu ngoại tuyến.

Các phép thử gồm che phụ lục trước A, che trang và ô, đảo kỳ cùng tiền, cùng hash khác cơ sở, trùng dòng, số cùng đuôi, còn chữ mất số, mất miễn, sai tuổi, ngày sự kiện, kênh và đơn vị, thay đổi hash hoặc phiên bản. Mốc 6 được tính, 12 bị giữ lại. Với chiều cao, giờ chồng, phí hỗn hợp, một đêm thiếu căn cứ, thay thế một phần và nhiều phòng khác khách, bài đạt khi trả lý do cụ thể và từ chối tính tổng. Các tình huống này chưa có thuật toán tính giá thật.

Tại `F:\zl-dimo`, chạy trong PowerShell với các phụ thuộc hiện có.

```powershell
node --test experiments/sale-phase-a/phase-a.test.mjs
node experiments/sale-phase-a/run.mjs --write
```

Lệnh kiểm tra phần có sẵn trong kho, chọn đúng nhóm ngoại tuyến đã chạy.

```powershell
$env:PYTHONUTF8='1'
node --test --test-name-pattern="^(vendored |JS validator |v3 exporter |exported fixture |zl-dimo guard |buildReplacementList |replacement CSV |open-ended |Rule |assignPolicyGroupCodes |Buoc 12|a .from N nights|conditions keep |detectHolidayRule |a period that |v3 export:|amounts are |a day range |a whole month |an email Word |a picture of a rate table |a day list )" tests/dimo-v3-export.test.mjs tests/dimo-v3-rules.test.mjs tests/rate-sheets.test.mjs
```

## Giới hạn và quyết định còn chờ

- Hai lượt là hai bộ đọc xác định theo mẫu, không phải hai chuyên gia đọc độc lập. Cả hai có thể bỏ sót tệp chưa từng có trong sổ và không được nhắc, vùng bị cắt trước khi nhận, ảnh hoặc ký hiệu hai bộ đọc cùng hiểu sai, ngoại lệ nằm ngoài cấu trúc nhận diện. PDF dùng chung PDF.js cho lớp chữ, OCR chỉ bổ sung kênh ảnh. Không khẳng định đã hiểu nội dung mọi vùng khi OCR có chữ.
- Chưa thử hợp đồng bên ngoài, các họ bố cục khác, tiền theo nghìn, năm mơ hồ hay OCR tiếng Việt trong bảng phức tạp. Kênh TA, hai người lớn, một phòng Deluxe Garden, tuổi tính theo từng đêm và các giá trị trả trễ chỉ là quy ước mẫu. Các giá trực tiếp bằng TA, tiền cọc 10%, trả trễ 100.000/giờ, ô mua thêm, lỗi tải và bảng ẩn là dữ liệu giả bổ sung cho ca âm.
- Chủ hệ thống cần chốt ưu tiên giữa hợp đồng, phụ lục và khuyến mãi, phạm vi thay thế, kênh chưa rõ, cách xác định tuổi, chu kỳ theo người/sự kiện, khoản được cộng tự động và người có quyền duyệt. Cần thống nhất quy ước vị trí Office, schema và API trước khi đưa JSON ra ngoài. Giao diện vẫn chờ DIMO duyệt.
- **Chỉ sang pha B khi được phép dùng tệp thật.** Tách họ mẫu, phiên bản và hash giữa tập phát triển và đánh giá. Hai người đọc mù đầu ra AI, ghi nhận cả vùng miễn phí và không có phí, xử lý bất đồng. Đo bỏ sót, cảnh báo đúng, nguồn chưa đọc, thu thừa và thời gian duyệt, kể cả mẫu không cảnh báo. Các phép che dòng ở đây không đo độ chính xác ngoài thực tế.
- **Pha C cần duyệt riêng.** Chốt phiên bản giao nhận rồi nhập xem trước trong môi trường tách biệt, kiểm hash gốc và so từng đêm với tổng. DIMO quyết định quyền duyệt và phép tính chính thức. Không suy tình trạng còn phòng từ hợp đồng.
