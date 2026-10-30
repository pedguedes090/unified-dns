# Unified DNS control plane

**Chưa triển khai cloud.** Chỉ dành cho quản trị, không đứng giữa đường DoH. `/dns-query` trả 404 dù caller có admin token.

## Hiện thực đã có

- `GET/PUT /api/config`: lưu cấu hình chuẩn có version, CAS `expectedRevision` và lease chống hai thao tác ghi chồng nhau.
- `GET /api/import/preview`: đọc rules hiện tại hai engine, không ghi. Giữ rules riêng từng engine.
- `GET /api/engines`: kiểm tra API hiện hữu; không gọi đây là kiểm tra sức khỏe DNS.
- `GET /api/sync/preview`: diff + hash hiện trạng.
- `POST /api/sync/apply`: bắt buộc revision và hash từ preview, read-back sau ghi, khôi phục bù khi lỗi. Không tự ghi đè chỉnh sửa ngoài luồng đã phát hiện.
- Sau đổi rule, xóa cache AGH trước rồi cache Sift để rule ở lớp sau không bị câu trả lời cũ của lớp trước che mất. Không xóa được cache thì không báo sync thành công. Cache ở thiết bị/router vẫn chịu TTL riêng.
- Header Bearer cho admin, không có CORS wildcard, từ chối write từ Origin khác.
- Limit payload, số rule và deadline riêng cho request engine; không ghi DNS query logs.

`schema.sql` tương thích SQLite/D1, nhưng hiện kiểm thử bằng SQLite local, chưa chứng minh runtime binding D1 trên Cloudflare. DB giữ revisions và audit; đây là bản chuẩn, không phải cache hoặc bản sao ổ đĩa engine.

## Cấu hình khi triển khai

Binding D1: `CONFIG_DB`. Tạo schema trước khi khởi chạy. Các secret bắt buộc: `ADMIN_TOKEN` (tối thiểu 32 ký tự ngẫu nhiên), `SIFT_ADMIN_USER`, `SIFT_ADMIN_PASSWORD`, `ADGUARD_ADMIN_USER`, `ADGUARD_ADMIN_PASSWORD`. Không đưa chúng vào frontend hoặc Git.

Hai biến origin: `SIFT_BASE_URL`, `ADGUARD_BASE_URL`; dùng HTTPS origin không có path, query hoặc credential. Chúng là các endpoint API quản trị, không phải tuyến DNS của client.

Các giá trị này chưa được tạo/bind trên Cloudflare. Không có database ID giả trong repo. Quyền OAuth hiện tại chưa được xác nhận đủ để upload Worker/tạo D1; lần cấp quyền trong phiên này đã hết thời gian chờ callback, không tự lặp lại.

## Quy trình sử dụng API

1. Đăng nhập quản trị ngoài băng; frontend sau này chỉ giữ token trong bộ nhớ phiên.
2. Đọc `/api/import/preview`, kiểm tra dữ liệu rồi `PUT /api/config` với `expectedRevision: null` cho lần đầu.
3. Chỉnh `commonRules`, `siftRules`, `adguardRules`. Tất cả ba mảng phải có mặt; mảng rỗng là chủ đích xóa, không phải field mặc định bị bỏ quên.
4. Lưu phiên bản mới bằng revision vừa đọc; gọi preview; chỉ áp dụng revision đã preview với `expectedHashes` cho `sift` và `adguard`.
5. Nếu `partial_failure`, giữ nguyên audit, đọc trạng thái và xử lý thủ công; không lặp POST mù. Hai người/ứng dụng không nên đồng thời sửa rules bằng UI gốc và dashboard mới.

## Chưa hoàn tất

- UI một quản trị viên, thiết bị/profile và phân nhóm rules.
- Đồng bộ filter subscriptions/clients; schema hiện chỉ nhận rule arrays, không thể đồng bộ upstream rồi tạo vòng lặp.
- Job/boot restore từ DB về engine sau restart. Hiện service production vẫn khôi phục từ bootstrap ban đầu, không tự đọc DB.
- Fencing ở backend cho trường hợp write đến cực trễ sau lease hết hạn; lease không biến hai API độc lập thành giao dịch nguyên tử.
- D1 migration live, authentication end-to-end và đo CPU thực tế trên Workers Free.

## Kiểm thử

Tại `F:\dns\unified-dns\cloudflare`, chạy `npm test` (Node 24 trở lên). Không cần provider token. SQL được chạy thật bằng `node:sqlite`; các API engine trong test dùng fetch giả có trạng thái, không thay production.
