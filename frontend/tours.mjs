// Product tour content. Pure data so the dashboard and the Node tests share one definition.
//
// Each tour:
//   id        stable key, stored with its version in SQLite once the user finishes or skips it
//   version   raise it to show the tour again; steps with `since` above the stored version are shown alone
//   auto      true = opens by itself the first time the dashboard is ready
//   menu      label and hint in the Hướng dẫn menu
// Each step:
//   target    value of a data-tour attribute on the page (never a CSS path); omit for a centred card
//   view      dashboard screen to open before looking for the target
//   placement preferred side for the card: bottom, top, right or left (falls back automatically)
//   art       optional illustration: mascot, done, notice, files
//   keys      optional shortcut chips; 'mod' shows Ctrl on Windows and ⌘ on macOS
//   kind      'intro' for the opening card (Bắt đầu hướng dẫn / Bỏ qua hướng dẫn)
//   since     tour version that introduced the step (default 1)

export const tours = {
  main: {
    id: 'main',
    version: 3,
    auto: true,
    menu: { label: 'Xem lại hướng dẫn', hint: 'Làm quen các màn hình chính' },
    steps: [
      {
        kind: 'intro', art: 'mascot',
        title: 'Chào mừng đến DIMO Travel',
        text: 'Sổ giá phòng gom ưu đãi từ nhóm Zalo và email nhà cung cấp về một chỗ, lưu ngay trên máy này. Chỉ mất khoảng một phút để làm quen.',
      },
      {
        target: 'nav', placement: 'right',
        title: 'Các màn hình chính',
        text: 'Thao tác để quét, sao chép thông báo và đẩy lên DIMO. Ưu đãi phòng, Khách sạn, Chờ xác nhận, Giá TA, Tin đã quét và Hết hạn để tra cứu và xử lý. Nhóm & lượt quét và Báo cáo để theo dõi độ phủ dữ liệu.',
      },
      {
        target: 'daily-notice', view: 'operations', art: 'notice',
        title: 'Thông báo ưu đãi hôm nay',
        text: 'Sau mỗi lượt quét, khung này soạn sẵn tin báo các ưu đãi mới trong ngày để bạn sao chép gửi nhóm. Nếu hôm nay chưa quét, hệ thống nhắc bạn quét trước.',
      },
      {
        target: 'zalo-scan', view: 'operations',
        title: 'Quét Zalo theo yêu cầu',
        text: 'Quét nhóm để tìm nhóm mới cần theo dõi, Quét người để chọn cuộc trò chuyện 1–1 cần theo dõi, Quét tin tiếp để lấy tin từ lần quét trước của từng nhóm và liên hệ. Khi đang quét, thẻ hoạt hình cho biết đã qua bao nhiêu nhóm. Quét nền vẫn tự chạy định kỳ cho các nhóm đang theo dõi.',
      },
      {
        target: 'ai-analysis', view: 'operations', since: 2,
        title: 'Phân tích AI',
        text: 'Cho biết còn bao nhiêu tin chờ AI đọc và quota Codex 5 giờ, 1 tuần còn lại bao nhiêu phần trăm. Nếu lượt phân tích bị gián đoạn hoặc hết quota, tin vẫn được giữ nguyên; bấm Tiếp tục phân tích khi quota mở lại, không cần quét lại Zalo.',
      },
      {
        target: 'gmail-scan', view: 'operations',
        title: 'Quét Gmail nhà cung cấp',
        text: 'Quét trong ngày hoặc Quét tiếp để nhập email báo giá, tệp đính kèm và bảng Google Sheets. Bấm Mở Gmail DIMO khi cần đăng nhập lại hộp thư.',
      },
      {
        target: 'ai-model', view: 'operations',
        title: 'Model phân tích',
        text: 'Chọn model Codex hoặc Gemini dùng để đọc tin và trích xuất ưu đãi. Bấm Quét model để cập nhật danh sách có trên máy.',
      },
      {
        target: 'dimo-sync', view: 'operations', since: 3,
        title: 'Đẩy dữ liệu lên DIMO',
        text: 'Sau khi dán khóa kết nối trong Kiểm tra hệ thống, bấm Đẩy lên DIMO để gửi hồ sơ khách sạn, ưu đãi và hợp đồng đã xác nhận. Bạn có thể bấm Xem trước để kiểm tra trước khi ghi.',
      },
      {
        target: 'dimo-pending-nav', placement: 'right', since: 3,
        title: 'Chờ xác nhận ghi đè',
        text: 'Mục trùng trên DIMO hiện tại đây kèm bảng so sánh hai bên. Bạn chọn Ghi đè, Chỉ liên kết, chọn khách sạn hoặc Bỏ qua; mọi thay đổi chỉ chạy khi bạn bấm.',
      },
      {
        target: 'filters', view: 'offers',
        title: 'Tra cứu ưu đãi phòng',
        text: 'Gõ tên khách sạn hoặc chọn nhóm rồi bấm Tìm. Trong danh sách bên dưới, Xem chi tiết mở trích đoạn nguồn, ô So sánh đặt hai ưu đãi cạnh nhau.',
      },
      {
        target: 'source-tabs', view: 'messages',
        title: 'Tin đã quét',
        text: 'Chuyển giữa Tất cả, Zalo và Email để xem lại tin gốc, tải tệp đính kèm hoặc mở email nguồn trong Gmail DIMO.',
      },
      {
        target: 'report-export', view: 'report', art: 'files',
        title: 'Báo cáo theo kỳ',
        text: 'Chọn kỳ bằng Từ ngày và Đến ngày, xem độ phủ dữ liệu Zalo và Gmail, rồi tải báo cáo dạng CSV, Markdown hoặc JSON.',
      },
      {
        target: 'system', placement: 'bottom',
        title: 'Trạng thái hệ thống',
        text: 'Huy hiệu cho biết quét nền Zalo có đang chạy. Kiểm tra hệ thống chạy lại các bước Chrome, Zalo, Codex, Gemini và Gmail. Làm mới tải lại dữ liệu.',
      },
      {
        target: 'weather', placement: 'bottom', since: 2,
        title: 'Thời tiết và giao diện',
        text: 'Nền trang đổi theo thời tiết ở Trường Vinh và theo buổi: ngày từ 6:00, đêm từ 18:00. Bảng và khung dữ liệu luôn giữ nền sáng. Bấm vào đây để xem dự báo vài giờ tới, tắt hiệu ứng động hoặc tắt nền thời tiết.',
      },
      {
        target: 'quota-buddy', placement: 'left', since: 2,
        title: 'Bình quota Codex',
        text: 'Bình ở góc phải dưới cho biết quota Codex còn lại và tự cập nhật khoảng mỗi phút. Nước vơi dần khi dùng, bình ngủ khi hết quota. Bấm vào để xem giờ quota mở lại và ước tính số tin còn xử lý được.',
      },
      {
        target: 'help', placement: 'bottom', art: 'done',
        title: 'Xem lại bất cứ lúc nào',
        text: 'Bấm Hướng dẫn ở đây để xem lại phần giới thiệu này hoặc hướng dẫn sao chép thông báo ưu đãi.',
      },
    ],
  },
  notice: {
    id: 'notice',
    version: 1,
    auto: false,
    menu: { label: 'Sao chép thông báo ưu đãi', hint: 'Soạn, sửa và gửi tin báo lên Zalo' },
    steps: [
      {
        target: 'daily-notice', view: 'operations', art: 'notice',
        title: 'Thông báo ưu đãi hôm nay',
        text: 'Khung này tự soạn tin báo các ưu đãi DIMO lưu lần đầu trong ngày, gồm cả nguồn Zalo và email.',
      },
      {
        target: 'notice-status', view: 'operations',
        title: 'Hôm nay đã quét chưa',
        text: 'Dòng trạng thái cho biết Zalo và Gmail đã quét lúc mấy giờ. Nếu còn nguồn chưa quét, thông báo chỉ gồm nguồn đã quét.',
      },
      {
        target: 'notice-editor', view: 'operations',
        title: 'Sửa trước khi gửi',
        text: 'Bạn có thể sửa trực tiếp nội dung trong khung. Dòng chữ xám ghi nguồn tin chỉ để đối chiếu và không được sao chép.',
      },
      {
        target: 'notice-copy', view: 'operations', keys: ['mod', 'V'],
        title: 'Sao chép rồi dán vào Zalo',
        text: 'Bấm Sao chép thông báo, mở nhóm Zalo rồi dán vào ô chat bằng {mod} + V.',
      },
    ],
  },
};

// The first auto tour the user has not finished or skipped at its current version, with the steps to show.
export function pendingTour(saved, registry = tours) {
  for (const tour of Object.values(registry)) {
    if (!tour.auto) continue;
    const seen = saved?.[tour.id];
    if (!seen) return { tour, steps: tour.steps };
    if (seen.version >= tour.version) continue;
    const added = tour.steps.filter(step => (step.since ?? 1) > seen.version);
    return { tour, steps: added.length ? added : tour.steps };
  }
  return null;
}
