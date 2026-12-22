# Hủy phòng, thay đổi và tiền cọc

## Đầu ra cho Sale

Sale cần biết nếu hủy lúc này thì mất bao nhiêu, tính trên khoản nào và phải báo bằng cách nào. Hiện đúng gói và số phòng trước. Chỉ giữ các cột thực sự có trong điều khoản hủy. Có thể cùng một khách sạn, phần giá chia mùa cao và thấp điểm, còn phần hủy chia ngày thường và lễ. Không dùng lịch của bảng giá để tự đặt tên lại chính sách.

1. Ghi một lần đơn vị thời gian và cơ sở phạt nếu cùng áp dụng cho cả bảng. Nếu khác, ghi ngay trên từng dòng. Tách rõ tổng tiền phòng, phần phòng hủy, một số đêm đầu, toàn đơn, phí dịch vụ, tiền đã cọc. “Hoàn cọc” không tự động đồng nghĩa “miễn mọi phí”.
2. Dùng hàng theo mức phí, cột theo loại ngày hoặc chiều ngược lại nếu ít cột hơn. Nhóm phòng là bộ chọn. Xem thử một nhóm khác không đổi báo giá. Giữ nguyên chữ “trên”, “dưới”, “từ”, “đến”, “trong vòng”, đơn vị giờ, ngày làm việc, hạn theo xác nhận đặt phòng. Nếu hiển thị khoảng theo ngày nguyên, phải giữ nguyên văn để đối chiếu. Không suy diễn giờ chốt.
3. Dòng cần xác nhận ghi đúng mốc và lý do khi mở chi tiết. Một khoản chưa rõ không ngăn nhập tiền phòng, cũng không biến thành giá trị 0. Không thu phí hủy khi tính tổng lưu trú.
4. Không đến, trả sớm, đổi ngày, giảm phòng, hủy đặt ăn, không hoàn cọc, bất khả kháng và cách thông báo có hiệu lực là các sự kiện riêng. Trường hợp ưu tiên như hủy trong ngày đến phải đứng trước quy tắc chung trong quyết định. Chỉ cho phép kết luận mức phạt khi thứ tự ưu tiên, gói, ngày, nhóm, đơn vị và cơ sở đều rõ.
5. Cùng nguyên tắc cho phụ thu và điều kiện khác. Nhóm theo hạng hoặc phạm vi có cùng bằng chứng, đưa số tiền và đơn vị lên đầu, chỉ liệt kê ngoại lệ đúng một lần. Không biến “không hoàn bữa sáng không sử dụng” thành “không hoàn tiền phòng”.

## Trích và đối soát

- Lượt A giữ bản gốc và dữ liệu từng điều kiện. Một dòng một tổ hợp của nguồn, phiên bản, khách sạn, thị trường, gói, hành động, nhóm phòng, loại ngày, mốc báo, tỷ lệ hoặc số tiền, cơ sở phạt. Giữ cả đơn vị, múi giờ hoặc giờ cắt nếu có, điều kiện phê duyệt và ngoại lệ. Dùng tham chiếu tệp, trang vật lý, bảng, ô, tiêu đề hàng cột, đoạn Word hoặc ô Excel chính xác.
- Lượt B lập danh mục vùng từ tài liệu độc lập với lượt A. Đếm ô có nghĩa kể cả ô gộp. Quét tiêu đề khác trang, chú thích, điều khoản cọc, giao dịch bất thành, điều khoản song ngữ và phụ lục. Dò hai chiều từ nguồn đến dữ liệu rồi từ dữ liệu về nguồn. So số dòng đơn thuần không phát hiện được việc thay nhầm một dòng bằng một dòng khác.
- Dùng các trường POLICY mà phiên bản V3 hiện có hỗ trợ, kèm bằng chứng bên cạnh CSV khi không biểu diễn hết. Không tự phát minh trường trong CSV. Giữ độc lập dữ liệu thô, bảng quy tắc và nội dung Sale. Nếu chỉ có đoạn văn cũ, đọc lại nguồn trước khi đổi phạm vi hoặc cấp trạng thái dùng được.
- Không lấy chính sách từ hợp đồng mọi thị trường để lấp trường trống của bảng nội địa. Gói ưu đãi chỉ kế thừa khi có điều khoản liên kết. Phụ lục thay thế cần bằng chứng phạm vi và ưu tiên. Nếu có hai nguồn cùng hạng phòng mà khác phiên bản, giữ riêng và xác định nơi có hiệu lực.
- So từng mốc trước, đúng và sau, kể cả 0 ngày và ngày đến. Dùng cả kiểm tra khoảng trống, chồng lấn, nhóm phòng đứt quãng và “từ N” khác “trên N”. Không lấp ngày chưa ghi, không làm tròn giờ thành ngày và không dùng mức nặng nhất làm mặc định.

## Bộ kiểm tra ngoại tuyến

Chạy từ thư mục kỹ năng với Python 3.10 trở lên.

```bash
python3 -B scripts/test_cancellation.py
python3 -B scripts/cancellation.py gia.csv nguon.pdf kiem-ke.json o-da-trich.json ma-goi
```

Đầu vào kiểm kê là mảng gồm các đối tượng có `page`, `table` đánh số từ 1 và `matrix` gồm các hàng văn bản, giữ giá trị null ở ô gộp. Đối chiếu độc lập bằng ảnh gốc. Đầu vào ô đã trích là mảng đối tượng theo `extract(matrix, ref)` trong `scripts/cancellation.py`. Xem ví dụ giả lập ở `scripts/test_cancellation.py`. Không dùng cùng kết quả của một lượt cho cả hai đầu rồi coi là kiểm chứng độc lập.

Bộ kiểm tra so mã gói, tệp gốc, trạng thái nguồn, SHA-256, vị trí ô, nội dung, ngưỡng, nhóm, loại ngày, đơn vị và cơ sở phạt. Đầu ra JSON có các khoảng riêng. `OVERLAP` là giao nhau, `GAP` là chưa ghi, `BILINGUAL_CONFLICT` là khác nhau giữa hai ngôn ngữ và `SEPARATE_EVENT` yêu cầu đọc điều khoản đi kèm. Báo lỗi nếu đổi tệp, thiếu ô hoặc sai phạm vi. Đưa đúng phần lỗi vào hàng kiểm tra và tiếp tục phần độc lập.

Giới hạn hiện tại gồm hai bố cục bảng tiếng Việt hoặc Việt–Anh đã nhận diện với mức miễn, 50% và 100%, mốc ngày nguyên. Hàm kiểm tra không tự quét tài liệu, không kiểm chứng vùng bị thiếu ở cả hai lượt, không tự đọc bảng dạng ảnh và không phê duyệt chính sách. Với mẫu khác, giữ nguyên nguồn, trích riêng từng điều kiện, thử lại bằng cách đọc phù hợp rồi bổ sung ca kiểm thử trước khi tự động hóa. Đối chiếu sau bảng vẫn bắt buộc khi có chú thích hoặc điều khoản riêng.

## Ca cần nhớ

| Dấu hiệu | Phép thử |
|---|---|
| Một đoạn lặp cùng tên mùa nhiều lần | Mở từng nhóm, kiểm số dòng theo nguồn, không bỏ hai nhóm cuối |
| Hai câu cùng chạm một ngày | Chỉ giữ ngày đó chờ xác nhận, so phí hai bên |
| Miễn khi trên N, mức kế tiếp tới N − 1 | Không kết luận tại N |
| Cùng một số phòng, thanh toán dùng dưới N, hủy dùng từ 1 đến N | Kiểm hai nghiệp vụ độc lập tại N |
| Tài liệu A không nói về không đến, tài liệu B có ghi | Chỉ hiển thị mức phạt khi gói thực sự thuộc B |
| Cùng mức phạt 50% | Thử đổi cơ sở thành đêm đầu, toàn kỳ, tiền cọc. Bộ so phải phát hiện |
| Gói khác cùng khách sạn | Đổi gói và kiểm không còn điều khoản cũ |
| Hạn theo COD hoặc ngày rời | Giữ mốc nguyên, xác nhận hạn hoặc khoảng chưa được nêu |
| Hai loại ngày trong một kỳ ở | Hiện cả hai, không tự chọn loại của đêm đầu hay mức cao hơn |
