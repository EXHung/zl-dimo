# Kết quả thiết kế lại giao diện DIMO

Dashboard dùng HTML, CSS và JavaScript thuần với IBM Plex Mono cục bộ. Nền kem ấm, viền đậm và các màu pastel dùng chung cho trạng thái, điều hướng và thao tác. Bảng ưu đãi trên desktop chuyển thành từng mục có nhãn giá và hạn đặt ở màn hình hẹp.

| Màn hình | Luồng đã triển khai |
| --- | --- |
| Ưu đãi phòng | Tìm khách sạn, xem giá, hạn và tin nguồn. Chọn hai ưu đãi của cùng khách sạn từ nhà cung cấp khác nhau và lọc những điểm khác biệt. Chỉ hiện giá thấp hơn khi hạng phòng, sức chứa, kỳ lưu trú, đơn vị, tiền tệ và thuế phí có thể đối chiếu. |
| Tin đã quét | Tìm trong nội dung theo nhóm hoặc khoảng ngày, mở tin đã lưu. |
| Cần xác minh | Xem nguồn và xác nhận phiên bản ưu đãi đang hiển thị. |
| Hết hạn | Xem và lưu trữ ưu đãi hết hạn, khôi phục mục đã lưu trữ và tra lịch sử. |
| Nhóm theo dõi | Xem trạng thái, tạm dừng hoặc tiếp tục nhóm đã được duyệt. |
| Báo cáo | Xem tổng hợp theo kỳ và nhóm, xuất CSV hoặc Markdown. |

Dashboard chạy trên `127.0.0.1` khi được mở bằng CLI. Giao diện dùng kho SQLite và các hàm nghiệp vụ hiện có. CLI, hợp đồng MCP, schema SQLite và cấu hình production được giữ nguyên. Kết quả quét tuần hiển thị riêng theo nguồn dữ liệu gốc.

## Kiểm thử

- `npm test` với `DIMO_TEST_BROWSER=1` đạt 16/16. Chrome kiểm tra điều hướng sáu màn hình ở 320, 390, 768 và 1024 px, so giá, tin nguồn, xác minh, lưu trữ và khôi phục, hủy xác nhận bằng Escape, tạm dừng nhóm và xuất CSV.
- Kiểm tra quyền truy cập dashboard bằng token phiên và kiểm tra nguồn yêu cầu. Thao tác thay đổi dữ liệu cần xác nhận. Các thao tác ghi được thử trên kho tổng hợp độc lập.
- Codex App Server tìm thấy MCP, đọc tin tổng hợp, ghi ưu đãi có nguồn và tạo báo cáo qua hợp đồng hiện có.

[Audit giao diện](UI_AUDIT.md) · [Kế hoạch thiết kế lại](UI_REDESIGN_PLAN.md) · [Quy chuẩn thiết kế](DESIGN_SYSTEM.md)

## Cập nhật sau khi dùng thử

Chi tiết ưu đãi đưa mức giá, thời hạn và điều kiện lên đầu. Trích đoạn nguồn và lịch sử mở riêng khi cần đối chiếu. Đã bỏ bước xác minh thủ công khỏi dashboard. Mục **Nhóm & lượt quét** hiển thị riêng số liệu của lần quét tuần và danh sách Collector theo dõi định kỳ. Kiểm thử Chrome đã cập nhật cho các luồng này và phiên bản hiện tại đạt 16/16 bài kiểm thử.

Kinh nghiệm chỉ có trong backend MCP. Khi phân tích một nhóm được duyệt, AI tra kinh nghiệm tham khảo, bảng giá hợp tác và chính sách phòng qua `get_processing_reference`. Bảng giá hợp tác không xuất hiện trong danh sách ưu đãi nếu nguồn không nêu khuyến mãi riêng.

Màn hình **Giá TA** hiển thị tóm tắt giá theo cơ sở, các đối chiếu đã lưu và những nguồn Google Sheets đã đăng ký. Mở **Xem chi tiết** để đọc hạng phòng, thời gian, chính sách và nguồn tương ứng. Dữ liệu link, chỉ mục tab và đối chiếu lưu ngoài Git trong `rate-sources` và `rate-comparisons` của kho dữ liệu cục bộ.
