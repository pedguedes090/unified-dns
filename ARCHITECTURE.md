# Unified DNS — kiến trúc đã chốt

## Quyết định của người dùng

- Giữ Sift và AdGuard Home để bổ trợ nhau.
- Chỉ dùng gói miễn phí; không nâng gói hoặc bật dịch vụ trả phí tự động.
- Cloudflare là control plane: DNS tên miền, dashboard quản trị và các API quản trị cần thiết.
- **Không đặt Cloudflare Workers, CDN proxy hoặc Tunnel trên đường truy vấn DoH.**
- Record tên miền cho DoH phải là DNS-only khi cấu hình. TLS kết thúc tại Northflank ingress.
- Không gửi query log DNS, domain truy vấn hoặc trace từng truy vấn sang Cloudflare Observability.

## Luồng mục tiêu (chưa áp dụng vào hai service đang chạy)

```text
Client / Router
    | HTTPS :443 /dns-query
    v
Northflank TLS ingress
    v
Sift: chính sách/lọc lớp đầu
    v
AdGuard Home: chính sách/lọc bổ sung
    v
DNS upstream

Admin --> Dashboard trên Cloudflare --> API quản trị trên Northflank
                       |
                       +--> cấu hình chuẩn/version và lịch sử thay đổi (cần triển khai)
```

Chuỗi không được tạo vòng lặp. Không tự bỏ qua một engine khi lỗi, vì có thể bỏ qua policy của engine đó. Mọi thay đổi luồng cần kiểm tra canary riêng cho từng lớp; cùng một rule ở cả hai chưa chứng minh được tính bổ trợ.

## Hiện trạng thực tế

- Hai service `sift` và `adguard-home` vẫn chạy image gốc đã pin, có URL DoH riêng; chưa nối chuỗi.
- `sift-data` đã được gỡ và xóa theo xác nhận; cả hai hiện dùng lưu trữ tạm. DoH GET/POST và rule canary đã kiểm tra lại sau xóa.
- Chưa tạo Worker gateway, chưa đổi DNS Cloudflare và chưa bật Observability trả phí.
- Các bản source sửa nằm trong `F:\dns\unified-dns\engines`, không thay đổi hai checkout gốc.
- Thay đổi đầu tiên: cả hai bổ sung `/control/unified/capabilities` sau cổng xác thực có sẵn; dùng để dashboard/controller nhận diện engine và phiên bản hợp đồng API. Đây không phải endpoint chứng minh sức khỏe DNS.
- Phần control plane, lưu cấu hình bền vững và cơ chế restore chưa được triển khai. Không được coi đồng bộ A sang B là backup khi cả hai ổ tạm.

## Cloudflare và email Observability

Email đính kèm nói về logs/traces từ 01/12/2026, không phải một khoản phí cho toàn bộ DNS hoặc dashboard. Tài liệu chính thức: https://developers.cloudflare.com/observability/pricing/ . Không suy ra tài khoản đang trả phí chỉ từ email thông báo.

Mục tiêu chi phí: không cho lưu lượng DoH tiêu tốn quota Worker; hạn chế logs quản trị, không bật Paid Observability. Việc dùng DNS-only cũng có nghĩa WAF/CDN của Cloudflare không bảo vệ trực tiếp origin DoH; cần rate limit và xác thực/phân quyền phù hợp tại Northflank và ứng dụng.

## Phần việc tiếp theo

1. Kiểm chứng bản sửa hai source và khả năng tương thích API, giữ nguyên auth.
2. Tạo controller cấu hình chuẩn; snapshot, diff, apply theo whitelist và kiểm tra read-back.
3. Nối Sift sang AGH, bảo toàn ClientID nếu có yêu cầu per-client; kiểm tra policy từng lớp và không bị vòng DNS bootstrap.
4. Xây dashboard Cloudflare riêng cho quản trị, không proxy DNS. Kiểm tra dữ liệu cá nhân và quota trước khi bật lưu telemetry.
5. Build/publish image sửa từ source có provenance rồi thay hai image đang chạy; hiện chưa thực hiện bước này.
