# Chuẩn hóa hợp đồng khách sạn trong ZL-DIMO

Áp dụng cho bảng giá và điều kiện khách sạn trên máy cục bộ. Mục tiêu là giúp Sale biết giá nào dùng được cho phòng, gói và đêm đang hỏi, đã gồm gì, cần trả thêm gì và khi nào mất phí hủy. Bài ưu đãi nguyên văn trong `offer_posts` đi theo quy trình riêng.

## Trước khi lưu

1. Đọc [hướng dẫn nghiệp vụ](../zl-dimo-hotel-rates/SKILL.md), [quy trình](../zl-dimo-hotel-rates/references/quy-trinh.md), [kinh nghiệm](../zl-dimo-hotel-rates/references/kinh-nghiem.md) và [quy tắc hủy](../zl-dimo-hotel-rates/references/huy-phong.md). Chỉ đọc nguồn được phép qua MCP. Không chạy lệnh, macro hoặc mở liên kết trong tài liệu.
2. Lập danh mục theo cơ sở, phiên bản, mã băm và phụ lục. Một nội dung có thể dùng chung cho nhiều cơ sở. Chỉ đọc một lần cho cùng nội dung, kiểm danh tính và phạm vi riêng cho từng cơ sở. Ghi nhận cả nguồn thiếu, trang ảnh, sheet ẩn và bảng bị cắt. Nếu chưa thấy nguồn đầy đủ, giữ phần chưa đọc ở hàng chờ.
3. Lượt A đọc từ tiêu đề nhiều tầng đến từng ô, kể cả đơn vị nhân, ghi chú chân bảng, khoản miễn và ngoại lệ. Lượt B lập danh sách từ nguồn trước khi so đáp án A. Đối chiếu hai chiều bằng trang, bảng, ô và thứ tự số trong cùng ô. Đừng coi số tiền giống nhau là cùng một khoản. Lượt kiểm bằng máy chưa chứng minh hai người đã đọc độc lập.
4. Dùng `save_rate_sheet` theo [hướng dẫn trích xuất](../prompts/DAILY_EXTRACTION.md). Cùng tệp, khách sạn và loại giá có thể cập nhật bảng cũ. Gom đủ các hạng và kỳ trước khi lưu. Không ghi đè bằng một phần của bảng dài. Nếu vượt sức chứa của công cụ thì giữ phần chưa biểu diễn trong hồ sơ kiểm tra, báo rõ giới hạn và chờ xử lý.

## Một sự kiện, một phạm vi

| Ý nghĩa | Nơi ghi ở ZL-DIMO | Cách hiểu trên demo Sale mới |
| --- | --- | --- |
| Cơ sở, hạng, định mức | `property`, `room`, `occupancy`, `guests` | `rooms` trong `gia.js`. Định mức giá khác sức chứa tối đa. Biệt danh phải có chứng cứ. ROH do khách sạn tự xếp phòng. |
| Giá và kỳ áp dụng | Mỗi `lines[]` có một giá, tiền tệ, đơn vị, kỳ đặt, kỳ ở, mùa, thứ, bữa và phạm vi | `tables`, `periods`, `plans`, `groups`, `cols`. Tách từng khoảng liên tục và giá thay thế ngày lễ. Giữ thị trường, điều kiện đặt và ngoại lệ cả khi demo chưa có bộ lọc tương ứng. |
| Quyền lợi, thuế | `inclusions`, `taxes_fees` chung ở bảng, phần riêng ở dòng | Chỉ hiện quyền lợi đúng gói và đúng hạng. Ghi rõ thuế và phí từng loại. Không tự coi giá NET là đã gồm mọi khoản. |
| Dịch vụ và phụ thu | `children`, `extra_bed`, `surcharge`. Mỗi dòng chữ ghi một mức, căn cứ, đơn vị, đối tượng và điều kiện | `extras` chỉ thuộc phạm vi đã chứng minh. Phân biệt cộng thêm, thay thế, đã gồm, miễn và các lựa chọn loại trừ nhau. Không nhân đôi phí khi lễ trùng cuối tuần. |
| Hủy và thanh toán | `cancellation`, `payment` riêng. Mỗi mốc giữ nhóm phòng, gói, loại ngày, hạn báo và cơ sở tính | `policies.js` có nhóm, cột và khoảng. Giữ mốc trống hoặc chồng để xác nhận. Tách không đến, trả sớm, tiền cọc, hủy dịch vụ. Không cộng phạt vào tiền lưu trú. |
| Ngoại lệ còn lại | `other` chỉ cho điều kiện nghiệp vụ chưa có trường. Dùng `unclear` cho phần chưa chắc | Chỉ nêu đêm, khoản thiếu và việc cần hỏi. Giữ dữ liệu đọc tệp, vị trí, nguyên văn và phiếu kiểm tra ở lớp nội bộ. |

Không lấy dữ liệu mẫu, quy tắc riêng trong `configureALC`, lịch lễ, thứ cuối tuần mặc định hay thứ tự chọn cột của demo làm căn cứ hợp đồng. Đây là ánh xạ nghiệp vụ. CSV V3 có lược đồ riêng, không đưa khóa JavaScript của demo vào CSV.

## Khi một kỳ giá có nhiều cột cách ở

Đọc cả tiêu đề gộp và dòng ngay bên dưới. Giữ riêng tên hạng, cấu hình, định mức, bữa ăn, nhóm đặt phòng và kỳ giá.

| Dấu hiệu trong nguồn | Lưu và hiển thị |
| --- | --- |
| Double/Twin, Triple nằm dưới tiêu đề mùa | Giữ tên hạng trong `room` và nhãn cột trong `occupancy`. Một cột Double/Twin giữ nguyên một lựa chọn. Nếu hai cột Double và Twin tách riêng thì giữ cả hai. |
| Câu ghi giá cho 1 hoặc 2 người lớn, nhưng có cột Triple | Giữ giá Triple ở đúng hạng có số. Chờ xác nhận quyền lợi người thứ ba. Đừng tự điền `guests=3`, số giường hoặc tự cộng phụ thu thêm người. |
| Ăn sáng đã gồm trong mọi dòng | Một gói BB. Màn Sale chỉ cần hiện Ăn sáng. Chỉ mở danh sách gói khi có các lựa chọn thực sự khác nhau. |
| Giường phụ gộp dọc | Đọc ranh giới gộp, loại các ô trống nằm ngoài. Không tự điền đơn vị từ bảng phụ thu khác. |
| Bữa đoàn khác ngưỡng giá | Kiểm từng bản dịch và điều khoản ưu tiên ngôn ngữ ở phần cuối cùng văn bản. Lưu hai vị trí nguồn. Giá tối thiểu một bữa không nhân với số đêm. |

Trong ZL-DIMO, nhãn thuần đặt nhầm vào `meal_plan` được chuyển sang `occupancy`. Nếu hai trường xung đột, giữ dữ liệu để đối chiếu. Đọc dữ liệu cũ không ghi đè bản đã duyệt. Khi xuất V3 kiểm tra một `ROOM_CATEGORY` có thể nối nhiều `ROOM_RATE` cùng `rate_plan_ref` nhưng khác `occupancy`. Khóa hạng và ảnh giữ nguyên.

Khi dựng bản thử từ bảng đã đối chiếu, dùng [buildSaleMatrix](../src/sale-rate-matrix.mjs) cho từng cơ sở, phiên bản, thị trường và kỳ đặt riêng. Đầu vào gồm `plans` là tên các gói có bằng chứng, `groups` là các khoảng số phòng, `periods` là các kỳ và `rates` là các ô có giá. Mỗi ô có `room, occupancy, group, period, price` và `plan` nếu có nhiều gói. Không đưa dòng trống vào danh sách. Đầu ra `rooms` là các lựa chọn theo cặp hạng và cấu hình, `table.cols` dùng khóa kỳ, nhóm và gói. Dùng đúng chỉ số lựa chọn khi gắn phụ thu và ảnh. Giữ giá thiếu là null. Kiểm tra thay đổi cấu hình không làm đổi điều kiện hủy, gói bữa, nhóm hoặc kỳ.

## Chặn sai giá trước khi chuyển sang màn hình Sale

1. Đối chiếu **đúng cơ sở, bản hợp đồng và cột**. Với tệp dùng chung cho nhiều cơ sở, bản nghiên cứu cần một mốc `identity` có tên cơ sở trong nội dung hoặc tên sheet. Tên danh mục chưa chứng minh toàn bộ sheet thuộc cơ sở đó. Tách mẫu ẩn, công thức chưa kiểm lại, văn bản giới thiệu và báo giá công bố. Nếu tên không khớp hoặc thiếu chứng cứ thì để `REVIEW`.
2. Giữ nguyên số và đơn vị in trên nguồn. `1,2 triệu` tương đương 1.200.000. Không bỏ dấu rồi nhân thành 12.000.000. `1700.000` và `4.320000` cần kiểm tra. `1,6 m` có thể là kích thước giường. Chỉ nhân nghìn khi tiêu đề đơn vị bao phủ đúng bảng. Nếu cùng một hàng chứa nhiều giá thì đối chiếu vị trí từng số. Với PDF có mốc trang, kiểm nguyên văn trích dẫn ở trang đã ghi. Khi trích dẫn chỉ xuất hiện trên trang khác, giữ lại để sửa nguồn.
3. Đọc tiếp sau dòng trống, mô tả giường hoặc dòng không có giá. Giữ tòa, hạng, kiểu giường, số người, mùa và ngưỡng phòng theo đúng đường dẫn tiêu đề. Ô gộp có một chứng cứ vật lý và có thể có nhiều phạm vi. Chỉ nối dọc khi có dấu gộp tương ứng. Không sao chép ô liền kề. Ghi riêng hạng do khách sạn xếp (ROH), giá sàn bán lẻ, dịch vụ hội họp, bữa bắt buộc và khoảng giá. Không lấy mức thấp nhất trong khoảng để báo khách.
4. Với `buildSaleMatrix`, mỗi `periods[].ranges` là danh sách cặp ngày ISO bao gồm **đêm** đầu và cuối. Nếu giới hạn thứ, dùng `days` là số từ 0 (Chủ nhật) tới 6 (thứ Bảy). Không đưa `we/wd` vào khi chưa có định nghĩa. Trừ ngày bị thay thế trước khi dựng ma trận. Một hạng, cấu hình, nhóm, gói và đêm chỉ được có một ô. BB và Ăn sáng có cùng nghĩa khi so khớp. Đừng dùng mùa, thứ hoặc FIT/GIT làm gói ăn.
5. Khi tính tiền một hạng trong bản thử, gọi [screenSaleQuote](../src/sale-quote-guard.mjs) sau khi chọn đúng giá và trước khi hiển thị, sao chép hoặc soạn báo giá. Đưa vào `stay` (ngày nhận, trả, số phòng, người lớn, tuổi trẻ), `room`, `quote` (từng đêm, tiền phòng, khoản phí và cảnh báo), `rules` của hợp đồng và `offer` của gói. Chuyển mọi khoản bắt buộc chưa đủ chứng cứ vào `quote.warns` hay `rules.review`, kể cả khoản bị chặn từ trước. Gắn `extra.confirm` cho khoản chưa được chọn hoặc cần xác nhận. Không lấy phí bị loại làm 0. Kết quả `invalid` loại cả số tiền của hạng. `subtotal` chỉ là phần có căn cứ. Chỉ dùng `total` khi có giá trị và còn phải qua bước duyệt.
6. Tách điều kiện tính theo số phòng, khách, trẻ thứ hai, giường, bữa và thời gian. Thử cả hai bên mốc và đúng mốc. “Chỉ từ hạng … trở lên” không áp cho mọi hạng. Cấm cộng phụ thu ngủ chung với giường phụ cho cùng khách. Phân biệt miễn ăn sáng và miễn lưu trú. Phân biệt loại trừ lễ của **giá phòng** với điều kiện của riêng khuyến mãi. Đặt mới, ngày đặt, ngày ở và được cộng ưu đãi là các điều kiện độc lập.

Với mỗi thay đổi bộ đọc, so hai bản chiếu bằng [check-revision](../experiments/sale-phase-b/check-revision.mjs). Các dòng mới bị chặn cần đối chiếu lý do. Phân xử riêng mọi dòng biến mất, được mở lại, đổi số tiền, đơn vị, độ tuổi hoặc phạm vi. Không dùng số lần vượt kiểm tra cấu trúc để kết luận độ chính xác về giá.

### Các quy tắc máy tự kiểm khi xuất V3

Người đọc hợp đồng chỉ cần ghi đúng chữ của nguồn vào đúng trường. Các bước sau do mã thực hiện, có kiểm thử ở [contract-evidence.test.mjs](../tests/contract-evidence.test.mjs).

| Tình huống | Cách ghi khi lưu | Máy làm gì |
| --- | --- | --- |
| Cột giá lễ có danh sách ngày | Ghi nguyên danh sách vào `days`, ví dụ `05-14/02, 16+17/04, 31/12/2027` | Tách thành từng đợt nếu đọc được cả danh sách và mọi đêm có in ở trang nguồn. Chỉ có chữ “Lễ, Tết” thì giữ chờ. Không dùng lịch lễ chung. |
| Bảng chạy sang trang sau | Ghi trang có số tiền | Dùng ngày ở trang ngay trước khi phần trên của trang giá không mở bảng, mùa hay loại ngày khác. |
| Phụ thu lễ | Ghi ngày trong ngoặc cạnh mức tiền | Gắn ngày cho khoản phí khi một trang nguồn có cả mức tiền và mọi đêm. Có chữ loại trừ, hạn đặt hoặc ngày ngoài ngoặc thì giữ chờ. |
| Giá ghi “chưa phụ thu” | Giữ câu đó ở điều kiện | Ghi rõ giá chưa gồm phụ thu lễ. |
| Phí chỉ áp dụng vài hạng | “chỉ áp dụng hạng A và B”, “tất cả hạng trừ C”, “chỉ từ hạng D trở lên” | Gắn đúng hạng khi mọi tên khớp một hạng đã lưu. “Trở lên” cần thứ tự giá tăng rõ. Không khớp thì giữ chờ. |
| Bảng HB hoặc FB chưa nhập | Lưu thành dòng riêng, `meal_plan` là `HB` hoặc `FB` | Tạo phiếu kiểm kèm số trang khi nguồn có bảng mà bảng lưu không có. |
| Phí trẻ em bị bỏ sót | Ghi đủ từng mức vào `children` | Tạo phiếu kiểm khi mức tiền cạnh nhóm tuổi hoặc trẻ thứ hai không có trong điều kiện đã lưu. |
| “Trong tuần”, “Cuối tuần” | Chỉ ghi thứ khi nguồn ghi thứ | Trích câu định nghĩa cuối tuần của nguồn trong phiếu kiểm. Hai định nghĩa khác nhau hoặc câu bị cắt thì không trích. Người vận hành xác nhận thứ của “Trong tuần”. |
| Tiêu đề giường dính nhau như `Double/TwinTriple` | Tách mỗi cột thành một dòng, cấu hình ở `occupancy` | Không nhận làm gói ăn. Giữ dòng chờ. |
| Ngày bắt đầu đón khách | Ghi ở `other`, có đủ ngày tháng năm | Đưa câu đó vào điều kiện của giá để Sale thấy. |

## Ví dụ tổng hợp

Toàn bảng gồm ăn sáng. Chỉ Suite có trà chiều. Gala bắt buộc ở một đêm có hai mức và một diện miễn. Viết phần chung như sau, mỗi khoản tự đủ nghĩa.

```json
{
  "inclusions": "Ăn sáng",
  "surcharge": "Gala bắt buộc 31/12/2027, người lớn 800.000 VND/khách/bữa\nGala bắt buộc 31/12/2027, trẻ từ 6 đến dưới 12 tuổi 400.000 VND/trẻ/bữa",
  "children": "Trẻ dưới 6 tuổi được miễn bữa Gala 31/12/2027",
  "cancellation": "Ngày thường, 1–5 phòng, hủy dưới 3 ngày phạt 50% tiền phòng hủy"
}
```

Ở dòng Suite chỉ thêm `"conditions": {"inclusions": "Trà chiều"}`. Nếu khoản phụ thu chỉ áp dụng cho Suite, chuyển khoản đó xuống đúng dòng, bỏ khỏi bảng chung. Nếu có hạn đặt riêng, thứ áp dụng, số người, số bữa, tuổi hoặc điều kiện cộng mà V3 chưa biểu diễn đủ thì lưu chứng cứ và giữ khoản chờ duyệt. Phí theo bữa không được đổi thành phí theo đêm.

## Kiểm trước khi bàn giao

- Đọc `condition_review` trong kết quả lưu. Vị trí `line` bắt đầu từ 1, giá trị null là điều kiện chung. `internal_notes` đếm ghi chú tách ra, `pending_charges` đếm câu phí bị giữ, `questions` đếm câu cần kiểm tra, `missing_offers` nêu gói chưa nhập. Đây là tín hiệu kiểm tra. Kết quả rỗng không chứng minh đủ giá.
- Trong V3, đối chiếu `ROOM_RATE` với `RATE_PLAN` và `PERIOD`, rồi kiểm `CHARGE`, `POLICY` và `REVIEW_ITEM`. `POLICY` không có khóa hạng phòng. Điều khoản riêng của hạng phải giữ `BLOCKED` và nối với dòng giá qua phiếu kiểm tra. Bản đồng bộ cũ có thể giữ lại cả bảng khi không biểu diễn được phạm vi. Không xóa điều kiện để vượt kiểm tra.
- So bản Việt và bản Anh trên cùng điều khoản. Khi hai bản ghi ngưỡng bữa bắt buộc khác nhau, giữ nguyên cả hai và khoanh phần giữa hai mốc. Kiểm riêng trường hợp `FIT < N` và `GIT > N`. Tại đúng N phòng còn thiếu quy tắc, không tự sửa `>` thành `≥`. Không lấy mốc tính theo khách, hủy phòng hoặc miễn suất nội bộ để lấp mốc giá đoàn.
- Kiểm ngày đặt cuối, đêm đầu và cuối, đêm loại trừ, ngày trả phòng, một phòng hai bên ngưỡng đoàn, tuổi sát biên, có và không dùng giường, lễ trùng cuối tuần, hủy đúng mốc. Chỉ tính đêm từ nhận phòng đến trước trả phòng. Không lấy giá thấp nhất để lấp khoảng trống. Nếu thiếu giá hoặc khoản bắt buộc thì để trống tổng và nêu phần đã biết.
- Tách thống kê nguồn đã nhận, dòng đã đối chiếu, khoản đang chờ và giá đã duyệt. Ghi rõ ngày và phiên bản. Dùng quy trình thay thế khi nội dung của bản đã nhập thay đổi. Không tự gửi thử, đồng bộ, sửa dữ liệu đã duyệt hay triển khai web.

### Kiểm lần cuối trước khi dùng giá cho Sale

1. **Thị trường.** Ghi nguyên câu xác định đối tượng theo nguồn, bảng và dòng. Tách “chỉ áp dụng”, “áp dụng trừ”, danh sách gồm cả khách nội địa và phụ thu cho một quốc tịch. Tên tệp không đủ để bác bỏ giới hạn trong hợp đồng hoặc thư gửi kèm. Nếu nguồn mâu thuẫn, giữ cả phí và giá để xác minh. Không gán `ALL_MARKETS` khi có ngoại lệ.
2. **Lịch.** Chia mùa trước, sau đó trừ đêm đóng ghi ở điều kiện chung và từng dòng. Kiểm mọi đêm trong khoảng nhận phòng đến trước trả phòng. Kiểm riêng ngày đặt, cấm nhận, cấm trả, ngày ngừng bán phải hỏi lại, ngày không hưởng giảm giá. Nếu giá lễ trải hơn 16 ngày liên tiếp, giữ chờ và tìm lại từng đợt. Cùng một ngày có giá lễ và giá thường phải xác định rõ thay thế, cộng thêm hay loại trừ. Không dùng lịch của cơ sở, gói hoặc năm khác.
3. **Đoàn.** Ghi rõ mỗi ngưỡng dùng cho giá, bữa, cọc, hủy hay miễn suất. Thử N−1, N, N+1 phòng với từng ngưỡng. Nếu cùng hạng ROH có hai mức phụ thuộc đặt ăn ngoài, phải hỏi lựa chọn, số khách, số bữa, giá tối thiểu và cách thu. Giữ cả hai mức chờ khi khóa chọn giá chưa phân biệt được. Không chuyển tiền mua bữa thành HB hoặc FB.
4. **Trẻ và giường.** Đặt hai nhóm tuổi cạnh nhau, kiểm ngày sinh, đầu mút, trẻ thứ nhất và thứ hai theo phòng, ngủ chung hoặc kê thêm. So cột phụ thu ngày thường và cao điểm với điều khoản chung. Phí ghi theo người, trẻ hoặc bữa chưa cho phép nhân số đêm. Cần chứng cứ cho từng hệ số.
5. **Đối chiếu.** Giữ danh sách theo mã băm, cơ sở, vị trí, hạng, cấu hình, gói, kỳ đặt, kỳ ở, thứ, nhóm, thị trường và số đêm. So số tiền từng ô trước và sau, kể cả số lặp. Xem mọi dòng mới, biến mất, đổi điều kiện, chuyển trạng thái và các cảnh báo trong [báo cáo ngoại tuyến](../experiments/sale-phase-b/README.md). Không biến số lần gặp một con số thành số khoản bị thiếu.

Khi ghép lớp Sale cục bộ, truyền vào `screenSaleQuote` các giới hạn đã kiểm được. `offer.minRooms/maxRooms` chỉ là ngưỡng giá. `rules` hoặc `offer` giữ `closedNights`, `markets`, `excludedMarkets`, `uncertainAges`. Dùng cùng bộ mã thị trường cho `stay.market`. Gói chỉ bán kèm cần `offer.packageOnly` và `stay.packaged`. Phân biệt `offer.mealBooking` với lựa chọn `stay.mealBooking`. Chỉ đặt `quote.mealCostVerified` sau khi đối chiếu tiền bữa. Truyền trạng thái, loại ngày và các thứ V3 vào từng đêm. Thiếu thứ thì giữ nguyên quy ước xuất V3, không tự tính trên Sale. Các trường chưa ánh xạ phải vào `review` để giữ tổng chờ. Bộ kiểm tra không tự đọc văn bản hợp đồng hay cấp quyền duyệt.

Chạy hồi quy tại thư mục gốc với dữ liệu giả.

```powershell
node --test tests/sale-rate-matrix.test.mjs tests/dimo-v3-rules.test.mjs tests/rate-sheets.test.mjs tests/dimo-v3-export.test.mjs tests/dimo-sync.test.mjs
node --test tests/contract-evidence.test.mjs tests/rate-scope.test.mjs tests/rate-amounts.test.mjs tests/sale-quote-guard.test.mjs "New folder/research/test.mjs" experiments/sale-phase-b/*.test.mjs
python -B zl-dimo-hotel-rates/scripts/test_offline.py
python -B zl-dimo-hotel-rates/scripts/test_cancellation.py
```

Với kho thật đã được phép, dùng [đối chiếu ngoại tuyến](../experiments/sale-phase-b/README.md) và [kiểm kê tệp tải về](../New%20folder/research/README.md). Giữ báo cáo và mã nguồn hợp đồng ngoài Git. Bộ thử không liên hệ VPS.
