# Design system DIMO

Nguồn chính của token nằm trong [dashboard.css](../../frontend/dashboard.css).

| Hệ thống | Quy tắc |
| --- | --- |
| Màu nền | Kem ấm theo các token nền. Hover dùng kem đậm hơn. |
| Điểm nhấn | Xanh dương pastel cho tiêu đề bảng và nút chính. Xanh cyan cho nút phụ. Xanh lá nhạt cho kết quả tích cực. |
| Typography | IBM Plex Mono cục bộ qua Fontsource, có Latin và tiếng Việt. Nội dung 400–500, nhãn và tiêu đề 600–700. Giá và thời gian dùng số có độ rộng cố định. |
| Viền và hình khối | Viền 2 px, radius 6/10/14/18 px. Bóng cứng 2/3/4 px cho nút, panel chính và dialog. |
| Điều khiển | Nút chính, phụ, outline, thao tác lưu trữ, trạng thái chờ và focus. Trường lọc dùng label thật. |
| Trạng thái | Nhãn có chữ. Lỗi và khoảng trống có thông báo cụ thể. |
| Responsive | Sidebar chuyển thành điều hướng ở trên tại 880 px. Ở màn hình hẹp, bảng ưu đãi hiển thị mỗi dòng thành một mục có nhãn. Các bảng rộng có vùng cuộn riêng có nhãn. |
| Hiệu ứng | Dịch chuyển nhẹ theo bóng khi nhấn. Tôn trọng prefers-reduced-motion. |

Chỉ hiện chênh lệch giá khi dữ liệu đủ để so sánh cùng hạng phòng, ngày ở, đơn vị và thuế phí. Dòng điều kiện khác nhau luôn có nhãn chữ.
