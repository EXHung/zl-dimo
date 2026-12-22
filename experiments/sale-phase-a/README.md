# Tra giá Sale • Pha A ngoại tuyến

[Báo cáo bàn giao, tám ca Sale, bằng chứng và lệnh chạy lại](KET_QUA.md)

Từ thư mục gốc, chạy `node --test experiments/sale-phase-a/phase-a.test.mjs` để kiểm thử hoặc `node experiments/sale-phase-a/run.mjs --write` để tạo bộ mẫu, CSV và JSON mới trong `reports/` tại đây. Chương trình chỉ tạo và đọc nguồn giả, không nhận đường dẫn hợp đồng ngoài.

## Ghi nhận trước khi viết bộ thử, 18/12/2026

Kho F:\zl-dimo, nhánh `price-validity-labels`, HEAD `ce7d5d9528e48c0d394f30686b5fac23b2be96da`, dimo-zalo-intelligence 0.1.0, Node 24.14.1. Có 26 tệp đã sửa và một tệp chưa theo dõi trước khi bắt đầu. Dùng các phiên bản đang có trên đĩa, kể cả thay đổi chưa commit. SHA-256 của `src/dimo-v3-export.mjs` là `8b9da7e060557546230dece3cd046ad4658df2b5ed83c922346ffe7f17f13117`. ROADMAP đã ghi nhận đến bước 12f của kỳ giá. Chứng cứ thử riêng đặt tại đây để không sửa ROADMAP đang dở.

### Đường đi hiện tại

1. `src/collector.mjs:collectGroup` giữ tin và tệp. `src/gmail-scan.mjs:runGmailScan` → `src/supplier-mail.mjs:importSupplierMail` lưu nguồn thư. Không chạy các bộ thu thập trong pha A.
2. `src/rate-sheets.mjs:claimMailFiles → readMailFile` hoặc `src/documents.mjs:readAttachmentDocument → extractDocumentText`. Ảnh dùng `src/ocr.mjs:recognizeImage` cục bộ. `pdfDocument` trả numPages nhưng chỉ ghép trang có chữ trong 40 trang đầu. Văn bản bị cắt ở 60.000 ký tự. `spreadsheet` giới hạn 600 hàng mỗi tab, bỏ tọa độ và ô trống, `wordDocument` chỉ đọc phần thân.
3. `prompts/DAILY_EXTRACTION.md` yêu cầu từng mức một dòng, phân biệt gói và phòng, chính sách có thể nằm ngoài bảng. `rateSheetInput → checkRateSheet → saveRateSheet` kiểm tra đoạn trích, số tiền, ngày và đơn vị, rồi lưu phiên bản. Đoạn trích có trong tài liệu chưa chứng minh đúng giao điểm hàng/cột hoặc đã đủ điều khoản.
4. `src/dimo-v3-export.mjs:exportHotelsV3Csv → buildHotelRecords` lấy `listRateSheets`, gọi `ensureSource`, `registerRoom`, `ensureRatePlan`, `ensurePeriod`, `extractChargesAndPoliciesFromConditions`. `extractMoneyFromClause` chọn một mức, `addCharge` có thể gắn ALL và bỏ liên kết gói. `pageCountFromText` lấy số lớn nhất trong nhãn trang và dòng giá, tối thiểu 1. Trang ở cấp bảng và trang dòng bỏ trống có nhánh dùng p1. Không dùng các giá trị suy ra này làm bằng chứng vật lý.
5. `src/dimo-v3-validate.mjs:validateForZlDimoExport → validateCsvText → parseRows` kiểm tra lược đồ, đồ thị tham chiếu và cảnh báo cục bộ. Bản Python tại `vendor/dimo/hotel_contract_v3.py:parse_rows` là ảnh chụp bộ đọc, có khác biệt quy tắc thứ trong tuần. `src/dimo-v3-push.mjs:buildFile → pushContractV3` kiểm tra giới hạn kích thước, trạng thái duyệt và hash bản xem trước. Dừng trước bước gửi, kể cả xem trước qua mạng.

### Bảng ánh xạ trước sửa

| Nhu cầu | Đầu vào → V3 3.0.0 giữ được | Mất, chưa rõ hoặc phải giữ riêng trong JSON |
|---|---|---|
| Cơ sở và phiên bản | property → HOTEL_LINK.hotel_ref (cột), target_hotel_id, expected_name. file_sha256 → SOURCE_DOCUMENT.sha256, filename, document_kind, inclusion, exclusion_reason | Sổ nhận, thời điểm, lỗi tải, phiên bản, phạm vi thay thế, một hash nhiều cơ sở. Chưa có sổ độc lập ở luồng xuất. |
| Phòng, gói | room → ROOM_CATEGORY.original_name, bed_config, max_adults, max_children. meal_plan → RATE_PLAN.code, meal_basis, inclusions, package_conditions | Mã gốc, sức chứa khác số khách đã gồm, quan hệ giữa gói cơ sở và giá cộng, miễn theo từng người. Các trường tùy chọn không chắc được điền. |
| Hiệu lực | stay_start/end, booking_start/end, season → PERIOD.group_code, kind, start_date, end_date, date_status, raw_text. ROOM_RATE.booking_window_group, day_applicability, days_of_week, holiday_rule, min_stay_nights, booking_segment, market_scope | Cận ngày/giờ, ngày loại, kênh trực tiếp/đại lý, xung đột và thứ tự ưu tiên. Không suy năm vì chỉ thấy tên mùa. |
| Giá | price, unit, currency, guests → ROOM_RATE.amount, raw_amount_text, currency VND, charge_unit ROOM_NIGHT, occupancy, room_ref, rate_plan_ref, period_group, tax_status, service_charge_status | Hệ số của chuỗi tiền, công thức, điều kiện áp dụng, bằng chứng theo ô và từng đêm. |
| Phụ thu | conditions.children/surcharge → CHARGE.charge_type, amount hoặc percent, age_min, age_max, age_max_inclusive, max_quantity, applies_to_rooms, rate_plan_ref, period_group, charge_unit, includes | Không đủ trường cho cận dưới mở, chiều cao, thứ tự trẻ, người/lần theo sự kiện, công thức hỗn hợp, điều kiện miễn và chống cộng trùng. Một câu có nhiều số dễ mất mức. Không hiểu đơn vị thì chặn. |
| Chính sách | conditions → POLICY.policy_type, normalized_rule_vi, time_value, penalty_basis, boundary_flags. REVIEW_ITEM và BLOCKED ghi vấn đề | Liên kết ngoại lệ với đúng dịch vụ, xác nhận, hạn mức, nguy cơ trùng, điều kiện đồng thời. Không coi cọc/phạt là giá. |
| Kiểm chứng | source_ref, page_ref, source_excerpt và SOURCE_DOCUMENT.page_count | Vị trí vật lý PDF, tiêu đề, đoạn Word, tab/ô, vùng không đọc được, số trang chưa xác định, nhiều ô cùng quy tắc, hash bố cục và phiên bản bộ đọc. Không mặc định trang 1 khi chưa biết. |

Không thay đổi cột hay enum, không xây giao diện, không xác nhận giá hoặc tình trạng phòng.
