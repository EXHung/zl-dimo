# Collector Zalo Web

## Chuẩn bị PoC

1. Xác nhận tài khoản, một nhóm và tác động có thể đổi trạng thái đã đọc. Tự động hóa có thể khiến tài khoản bị hạn chế. [Zalo Help](https://help.zalo.me/huong-dan/chuyen-muc/quan-ly-tai-khoan-zalo/loi-thuong-gap/tai-khoan-zalo-bi-tam-thoi-vo-hieu-hoa/)
2. Dùng `node src/cli.mjs login --live --confirmed`. Quét QR bằng Zalo trong cửa sổ riêng rồi đóng để Chrome lưu phiên.
3. Dùng `node src/cli.mjs groups enroll --live --name "TÊN CHÍNH XÁC" --confirmed --approve-read`. Lệnh lấy ID từ hàng nhóm duy nhất khớp tên trên giao diện và gắn kho với ID của phiên. Khi có cấu hình khác đã kiểm chứng, dùng `web-config --live --file ABSOLUTE_PATH --confirmed`.
4. `config/zalo-web.json` chứa selector đã đối chiếu với một nhóm. Collector xác minh hàng nhóm đang được chọn, tiêu đề khung chat và group ID ở cuối `data-qid` của từng tin. Khi không xác minh được, Collector dừng lượt đọc. Danh sách nhóm hiển thị có virtualization. Lệnh enrollment chỉ tìm hàng đang có trên giao diện, nên nhóm ngoài vùng hiện tại cần kiểm tra thủ công.
5. Dùng `collect --live --once` để đặt baseline. Nhờ người dùng tự gửi tin thử hoặc chờ tin mới tự nhiên. Chạy lại `collect --live --once` để đối chiếu nội dung, thời gian và ảnh. Xem lỗi và checkpoint qua `status` và `groups list`. Không dùng dữ liệu thật trong fixture hoặc tài liệu dự án.

Mỗi poll xác minh account, nhóm và vùng tin, chỉ đọc tối đa 80 phần tử DOM đang hiển thị. Hỗ trợ tab mới trong một profile, một nhóm mỗi lượt. Không cuộn ngược lịch sử. Sau khi mất anchor, hệ thống ghi gap và lấy mốc có thể kiểm chứng. Thời gian lấy khi dấu thời gian trong DOM khớp giờ hiển thị. Những mục chưa đối chiếu giữ `sent_at=null`. Các ảnh album được lưu theo từng ID nguồn. Hỗ trợ ảnh trong blob cùng origin hoặc origin HTTPS được duyệt, tối đa 8 MiB. Hành vi ghi metadata và tải file tài liệu trong Zalo thật cần kiểm chứng.

Nếu phiên hết hạn hoặc bị hạn chế, collector chuyển sang `action_required`. Chỉ đăng nhập lại theo yêu cầu của Zalo. Lệnh `forget-login --live --confirmed` xóa profile của DIMO sau khi collector dừng. Có thể quản lý hoặc thu hồi phiên từ giao diện bảo mật Zalo.
