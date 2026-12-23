# Tình huống rút ra từ thử nghiệm

Các ca về bảng hủy nhiều nhóm phòng, hai thị trường, mốc trống, nhầm cơ sở phạt, mất cọc và chính sách gói riêng nằm trong [hướng dẫn hủy phòng](huy-phong.md). Tìm trong sổ cục bộ theo tiền tố `CANCEL-`.

Các mã ở đây dùng để tra lại phương pháp trong sổ riêng. Chỉ dẫn sau không chứa bảng giá khách sạn. Khi gặp tình huống mới, tự đặt mã bền vững riêng theo cơ sở, loại lỗi và phạm vi. Đừng dùng tên tệp làm mã duy nhất.

| Mã | Dấu hiệu | Quyết định và phép thử ngược |
|---|---|---|
| AL01 | Nhiều gói đã hết hạn | Kiểm từng đêm, loại ngày trả phòng. Thử ngày cuối hiệu lực và đêm liền sau. Không đẩy giá cũ lên đầu. |
| AL02 | Số tiền nằm trong chính sách | Dò cả số viết tắt. Khớp phí với gói, nhóm phòng, ngày và điều kiện tối thiểu. Thử trước và sau mốc cuối tuần. |
| AL03 | Một đêm trùng lễ và cuối tuần | Gắn điều kiện vào mã khoản gốc. Một khoản thỏa hai điều kiện chỉ ghi một lần. Hai khoản riêng chỉ cộng khi có căn cứ. Nếu mơ hồ, nêu đích danh đêm bị ảnh hưởng. |
| AL04 | Khuyến mãi loại trừ một số ngày | Kiểm điều khoản quay về bảng gốc, có được ghép từng đêm, ngày đặt và số đêm tối thiểu. Không tự lấy giá thấp nhất. |
| AL05 | Cùng tuổi nhưng khác cách ngủ | Hiện các lựa chọn phù hợp. Mức đã gồm giường không cộng thêm phí kê giường. Thử cả hai lựa chọn và không có trẻ. |
| SS01 | Miễn ngủ chung, có tiền ăn | Gắn miễn với dịch vụ được miễn. Mức tiền đã là giá trẻ em thì không tiếp tục nhân phần trăm. Kiểm theo khu. |
| AT01 | Ghi chú và bảng trái nhau | Lưu cả hai vị trí. Tìm phụ lục có hiệu lực. Khoanh đúng hạng, dịch vụ, ngày. Không chọn theo thứ tự đọc. |
| LC01 | Miễn phụ thu đặt sớm và có bữa bắt buộc | Tách tiền phòng và tiền ăn. Kiểm mốc đặt đúng, trước và sau một ngày. Xem miễn có bao gồm bữa ăn. |
| NV01 | Tháng rời trên bản scan | Đối chiếu từng cột. Giữ các tháng trống. Thử đúng một tháng nằm trong khoảng trống. |
| MT01 | Phụ lục thay đổi một quyền lợi | Chỉ thay điều khoản được ghi rõ, giữ phần khác. Kiểm ngày hiệu lực, trần số phòng miễn và đoàn dưới ngưỡng. |
| HC01 | Hai biểu giá giao nhau ở ngưỡng đoàn | Phân theo bữa ăn, ngày trong tuần và cam kết số lượng. So sánh một phòng dưới ngưỡng, đúng ngưỡng, một phòng cao hơn. |
| KI01 | Phí phần trăm và bé thứ hai | Lưu giá làm căn cứ, thứ tự chiết khấu, trần miễn. Thử tuổi biên, số thứ tự trẻ và năm bị in lệch. |
| LU01 | Nhiều trang tính, giá ROH | Đọc tất cả sheet. ROH cho phép khách sạn tự xếp phòng, không đồng nhất với cam kết hạng. |
| XL01 | Biết giá lễ nhưng thiếu lịch hoặc hiệu lực | Ghi nhận ô giá, không suy ngày. Không dùng lịch lễ, định nghĩa cuối tuần hay thuế của nguồn khác. |
| CB01 | Combo có nhiều đơn vị | Tách người/combo, phòng/đêm, trẻ/combo. Kiểm phép nhân độc lập cho mỗi dịch vụ. |
| RV01 | Dòng chữ nhỏ dưới ảnh | Đọc cả chân bảng, ngoại lệ và số phòng tồn. Không hiểu số lượng phòng là sức chứa. |
| IM01 | Tiêu đề gộp hai tầng | Ghi đường dẫn từ mùa đến loại ngày rồi tới ô. Không coi cột công bố là giá hợp đồng. |
| IM02 | OCR thừa chữ số | Đối chiếu vùng ảnh và cách đọc khác. Độ chênh lớn là tín hiệu. Không tự sửa một chữ số theo mức giá quen thuộc. |
| GRID02 | Cột tòa nhà và hạng gộp dọc, dòng trống giữa các giá | Chỉ nối theo dấu gộp vật lý, giữ vị trí ô gốc. Kiểm cả khu vực sau dòng trống và hàng văn bản. Tách bảng hạng, giường, giá sàn, hội trường và khoảng đơn giá. |
| UNIT02 | Dấu tiền không chuẩn hoặc chưa rõ đơn vị | Đọc đúng đơn vị ngay trên bảng. Thử giá sai gấp mười, giá ghi nghìn, kích thước giường và giá theo khách thay vì theo phòng. Nếu chưa phân giải thì giữ đúng ô chờ kiểm tra. |
| SCOPE02 | Một khoản có hạn chế về hạng, thời điểm hoặc người dùng | Đối chiếu “chỉ từ hạng”, “trừ”, cuối tuần, giờ, tuổi và thứ tự trẻ với trường thực sự dùng để tính. Không suy phụ thu giường khi chỉ biết có khách thứ ba. |
| VERIFY02 | Đúng tiền nhưng sai cơ sở hoặc sai trang | So trích dẫn nguyên cụm, đối chiếu tiêu đề sheet, loại trang và tên cơ sở. Dòng cùng số ở nơi khác chưa chứng minh đúng hạng. Không gán trang vật lý cho Word theo số hàng. |
| OCC01 | Double/Twin và Triple lặp dưới nhiều mùa | Ghi cấu hình theo từng ô có giá. Một hạng có hai cấu hình vẫn dùng chung gói ăn sáng nếu có căn cứ. Thử hạng không có Triple, ô trống cuối vùng gộp, khách thứ ba và phụ thu riêng để tránh cộng hai lần. |
| LANG01 | Hai ngôn ngữ ghi khác số phòng cho một bữa bắt buộc | Tìm điều khoản ưu tiên còn hiệu lực trong chính văn bản. Nếu có căn cứ, dùng ngưỡng bản ưu tiên riêng cho bữa. Kiểm trường hợp không có ưu tiên, ưu tiên ngược, số khách thay số phòng và ngưỡng giá đoàn độc lập. |
| EX01 | Thực đơn có giá tiền | Phân loại dịch vụ ăn. Chỉ nối vào lưu trú khi có điều khoản chỉ dẫn. |
| EX02 | Trang đăng nhập giả tệp tải | Ghi thiếu tài liệu, chờ nguồn được cấp quyền. Không chạy nội dung trong tệp. Tiếp tục các nguồn hợp lệ khác. |
| MARKET03 | Tên bảng và đối tượng khác nhau | Đọc điều kiện trong thư và hợp đồng, phân biệt chỉ áp dụng, loại trừ và chỉ phụ thu một nhóm. Giữ giá lẫn phụ thu khi thị trường chưa rõ. |
| DATES03 | Lịch nằm ngoài tên kỳ | Trừ đêm đóng sau khi chia mùa. Kiểm từng đêm và từng gói, tách cấm đến, cấm trả, hạn đặt và giới hạn ưu đãi. |
| AGE03 | Hai nhóm tuổi bỏ trống hoặc chồng đúng một tuổi | Kiểm tuổi ngay dưới, đúng và trên mốc. Kiểm giường, thứ tự trẻ và bữa theo từng phòng. |
| MEAL03 | Cùng hạng và kỳ, hai mức theo lựa chọn đặt ăn | Tách điều kiện mua bữa, số bữa và mức chi tối thiểu. Giữ cả hai mức chờ nếu bộ chọn chưa phân biệt được. |
| UNIT03 | Phí theo người bị thêm đơn vị đêm | Đối chiếu tên cột và đơn vị gốc. Không nhân đêm nếu chưa được xác nhận. |
| THRESH03 | FIT tối đa, từ mốc kế tiếp hỏi giá | Ghi biên gồm hoặc loại, không dùng ngưỡng cọc, ăn, hủy hoặc miễn phí thay giá. |
| HOLIDAY04 | Giá lễ gồm nhiều đợt rời nhau | Tách từng đợt từ danh sách in cạnh cột giá. Kiểm từng đêm trên trang nguồn, năm bị in lệch và bảng chạy sang trang. Cột chỉ ghi “Lễ, Tết” phải hỏi khách sạn. |
| ROOMFEE04 | Phí giường chỉ áp dụng vài hạng | Khớp từng tên với hạng đã lưu. “Trở lên” cần thứ tự hạng theo giá. Một tên lạ thì giữ cả khoản. |
| WEEKEND04 | Câu định nghĩa cuối tuần nằm cạnh cột trong tuần | Chỉ đọc phần sau chữ “cuối tuần” và trước nhóm ngày kế tiếp. Nối dòng bị ngắt. Có hợp đồng ghi thứ Sáu và thứ Bảy, có nơi chỉ thứ Bảy, thứ Bảy và Chủ nhật, hoặc cả ba. |
| PACK04 | Giá trọn hai đêm của ưu đãi ở 2 trả 1 | Lưu thành gói riêng với số đêm. Không ghi là giá một đêm, không nhân thêm. |
| DOC03 | Word cũ thiếu phần đệm cuối | Kiểm độ dài các luồng, thứ tự từng số tiền và hai bản đọc tạm. Văn bản khớp vẫn cần xem bố cục. |

## Kinh nghiệm khi phục hồi dòng V3

**V3-LINK-01**. Một khoản hỏng cấu trúc có thể còn phiếu cảnh báo trỏ vào nó. Nếu tách mỗi khoản, phiếu treo sẽ làm tệp tiếp tục bị từ chối. Kiểm đồ thị tham chiếu. Lưu cả khoản và phiếu chỉ liên quan tới khoản đó trong gói phục hồi, sau đó kiểm lại phần còn lại và thử bổ sung đủ cả hai. Đối chứng bằng phiếu có thêm một giá phòng hoặc mức BLOCKER. Hai trường hợp này cần dựng lại đúng phạm vi, không được tự gỡ phiếu. Cách xử lý này chỉ áp dụng cho dữ liệu nháp chưa nhập.

Quy tắc phổ quát là cách đối chiếu. Các con số, ngưỡng, định nghĩa cuối tuần, nhóm phòng và chính sách cộng phí đều phải được chứng minh lại từ nguồn đích.
