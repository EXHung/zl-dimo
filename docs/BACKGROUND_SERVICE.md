# Chạy nền và phục hồi

Windows dùng Task Scheduler chạy theo người dùng, một instance, không cần cửa sổ terminal, thử khởi động lại tối đa ba lần sau lỗi tiến trình. macOS dùng LaunchAgent theo phiên GUI, `RunAtLoad` và restart khi tiến trình thoát lỗi. Collector chạy độc lập với ứng dụng Codex, nút tắt màn hình, chuột và bàn phím. Trình duyệt cá nhân được dùng bình thường vì DIMO có Chrome profile riêng.

Sau khi cài task hoặc agent, chạy `start` một lần để bật Collector. Khi đăng nhập lại hệ điều hành, tác vụ OS đọc cờ đã lưu. `stop` tắt cờ và đợi đóng tiến trình. `restart` dừng rồi chạy lại. `uninstall` gỡ đăng ký và giữ dữ liệu. Không cần chạy quyền quản trị. Việc chặn Windows Script Host hoặc chặn tạo task bởi quản trị viên có thể ảnh hưởng bộ cài.

| Tình huống | Cơ chế |
| --- | --- |
| Không có nhóm | Trạng thái `waiting_groups`, không mở Chrome. |
| Mất mạng hoặc browser crash | Ghi lỗi và gap. Backoff bắt đầu từ khoảng poll và tăng tối đa 15 phút. |
| Đóng Chrome cá nhân hoặc đóng Codex | Không liên quan đến Chrome headless của Collector. Collector vẫn cần phiên Zalo riêng hợp lệ. |
| Khóa màn hình hoặc tắt màn hình | Thiết kế dùng browser headless. Cần live test cùng phiên OS trước khi nghiệm thu. |
| Sleep hoặc tắt máy | Không có thu thập khi máy không chạy. Heartbeat và checkpoint ghi nguy cơ gián đoạn khi phục hồi. |
| Thay đổi DOM, đăng xuất, hạn chế | `action_required`. Xem mã lỗi trước khi người dùng khởi động lại. |

Collector duyệt lần lượt các nhóm đang hoạt động và đã được duyệt, rồi mặc định nghỉ 120 giây trước vòng kế tiếp. Nhóm mới bắt đầu bằng việc ghi mốc tin cuối. Từ vòng sau Collector tìm tin mới kể từ mốc đó. Một tài khoản chỉ chạy một Collector dưới cùng tài khoản OS. Khi chuyển máy, dừng bản cũ trước. Trạng thái `heartbeat_stale` hoặc gap luôn phải xuất hiện như nguy cơ thiếu dữ liệu trong báo cáo. Kiểm thử restart thật và sleep/wake trên cả hai OS còn nằm trong roadmap.

Trên Windows, đã dừng và chạy lại task thật rồi xác minh Chrome kết nối từ profile giữ phiên. Đăng nhập lại hệ điều hành, sleep/wake và khóa màn hình vẫn cần kiểm thử riêng.

Các chế độ quét tin trong dashboard dùng chung khóa phiên với lịch tự động. Lịch sử được ghi từng phần, khử trùng theo ID tin Zalo và giữ checkpoint thu tin mới. Hàng đợi có một lượt hoạt động. Tệp ảnh không tải được hoặc vượt hạn mức tải được báo là quét một phần. Khi bật quyền phân tích cục bộ cho phạm vi MCP đang hoạt động, Collector gọi Codex CLI ở chế độ một lần; nếu quyền chưa đủ, tin vẫn được lưu SQLite và giao diện hiển thị trạng thái chờ quyền AI.

**Quét tin tiếp** dùng thời điểm quét gần nhất của từng nhóm, bắt đầu từ giây liền sau. Ví dụ mốc `10:00:00` cho phép lưu tin từ `10:00:01`. Thiếu mốc thì nhóm được báo riêng. Khi đọc thiếu khung lịch sử hoặc thời gian tin chưa rõ, lượt này không tiến mốc theo thời gian.

Nếu nhóm đã duyệt vắng khỏi danh sách hội thoại, Collector thử tìm theo tên và chỉ mở kết quả có đúng mã nhóm đã lưu. Khung chat đúng nhóm nhưng không có tin hiển thị được báo riêng.
