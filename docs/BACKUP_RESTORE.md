# Backup và restore

Tạo snapshot nhất quán khi Collector đang chạy bằng `node src/cli.mjs backup`. Thêm `--live` cho kho thật. Lệnh trả đường dẫn thư mục chứa SQLite snapshot, các blob theo hash và manifest. Sao chép toàn bộ thư mục backup.

Khôi phục vào thư mục tuyệt đối mới nằm ngoài repo.

```sh
node src/cli.mjs restore --file ABSOLUTE_BACKUP_DIRECTORY --data-dir ABSOLUTE_NEW_DIRECTORY --confirmed
node src/cli.mjs doctor --data-dir ABSOLUTE_NEW_DIRECTORY
```

Thêm `--live` ở cả hai lệnh nếu backup thuộc kho live. Restore kiểm tra SHA-256 từng blob, hash SQLite, `quick_check` và khóa ngoại. Kho khôi phục giữ tin nhắn, checkpoint và lịch sử nghiệp vụ. Trạng thái tự thu và quyền AI được tắt. Batch chưa khóa sổ quay lại hàng đợi.

Chuyển kho giữa máy Windows và macOS bằng snapshot này. Dừng Collector máy cũ trước khi chạy trên máy mới, rồi đăng nhập lại qua profile Chrome của máy mới. Profile, cấu hình web và lịch OS cần thiết lập riêng. Đặt backup trong thư mục hạn chế truy cập vì có nội dung đối tác. Hệ thống chưa bật chính sách dọn dẹp tự động.
