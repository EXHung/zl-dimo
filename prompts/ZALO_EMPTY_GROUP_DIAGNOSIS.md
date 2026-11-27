# Chẩn đoán nhóm Zalo mở được nhưng không hiển thị tin

Bạn đang làm việc trong dự án DIMO Zalo Intelligence. Đọc `AGENTS.md` và `ROADMAP.md` trước khi thao tác. Hãy tìm nguyên nhân Collector chưa đọc được tin sau khi đã mở đúng nhóm Zalo Web, rồi sửa và kiểm chứng nếu có đủ bằng chứng.

## Dấu hiệu cần đối chiếu

- Đối chiếu lượt **Quét lại nhóm lỗi** và mã trả về. Trạng thái Codex xử lý hàng đợi thuộc bước phân tích riêng.
- Kiểm tra ô `#contact-search-input`, kết quả `group-item-<id>`, tiêu đề khung chat và các hàng tin nhắn sau khi mở. Kiểm tra cả thông báo giới hạn lịch sử Zalo Web.
- Lấy danh sách lỗi từ `scanFailures(db)` trong `src/manual-scans.mjs` của kho live. Giữ tên và mã nhóm thật ngoài Git.

## Thực hiện

1. Đọc `WebCollector.locateGroup`, `openFromSearch`, `snapshot`, `browserSnapshot` và `readVisible` trong `src/web.mjs`. Dùng phiên Chrome riêng của Collector. Giữ khóa tài khoản để tránh hai tiến trình dùng chung profile và khôi phục Collector nền khi kết thúc.
2. So sánh một nhóm đã duyệt đọc bình thường với một nhóm lỗi. Kiểm tra DOM và trạng thái người dùng nhìn thấy sau khi mở qua tìm kiếm, trước và sau Escape. Phân biệt khung chat rỗng thật, lịch sử chưa tải, viewport/selector thay đổi, app yêu cầu đồng bộ/đăng nhập, và khả năng mở sai khung. Chỉ quy nguyên nhân khi có bằng chứng. Sau đó kiểm chứng trên các nhóm còn báo lỗi.
3. Chỉ mở nhóm đã được duyệt có mã ổn định khớp. Giữ ràng buộc đúng origin, đúng tài khoản, đúng khung chat và mã tin thuộc nhóm trước khi đọc hoặc lưu. Dùng giao diện Zalo Web, không đọc cookie/token, không gọi giao thức ẩn, không vượt cơ chế bảo mật, không gửi hoặc tương tác với tin nhắn. Dữ liệu thật chỉ đưa vào AI qua MCP trong phạm vi đã duyệt. Nếu cần người dùng đăng nhập hoặc xác nhận đồng bộ trên thiết bị chính, ghi rõ thao tác được Zalo yêu cầu.
4. Nếu tìm được cách đọc hợp lệ, sửa đúng phần hỏng, giữ checkpoint và khử trùng theo ID tin. Kiểm tra một nhóm đọc được bình thường, đường mở qua tìm kiếm, và trường hợp đã mở nhưng chưa có dữ liệu. **Quét lại nhóm lỗi** chỉ gỡ nhóm thực sự quét thành công. Giữ các nhóm còn lỗi cùng lý do cụ thể.
5. Báo kết quả theo số nhóm đã thử, số mở đúng, số đọc được, số bản ghi mới và số còn lỗi. Ghi bằng chứng tổng hợp vào `ROADMAP.md`. Tránh đưa nội dung tin, tên nhóm thật, ảnh chat hoặc dữ liệu phiên vào Git. Dọn tệp tạm do lượt kiểm tra tạo ra.
