# Unified DNS

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Một quản trị viên, nhiều thiết bị/profile. Người dùng đã xác nhận mô hình này trong chat.

## Product Purpose

Vận hành một hệ thống DNS có hai engine bổ trợ: Client → Northflank → Sift → AdGuard Home → upstream. Dashboard trên Cloudflare chỉ quản trị; không proxy, cache hoặc ghi log lưu lượng DoH.

## Operating Context

- Hai Services hiện tại trong project Northflank `dun`, team Free, region `europe-west`.
- Giới hạn chi phí: chỉ dùng tài nguyên miễn phí. Không tự nâng gói hoặc bật Observability trả phí.
- Mã sửa phát triển trong `F:\dns\unified-dns\engines`; các checkout ban đầu giữ nguyên.
- Cả hai service đang dùng ổ tạm; cần bản cấu hình chuẩn nằm ngoài container và cơ chế phục hồi. `sift-data` đã xóa theo xác nhận.

## Capabilities and Constraints

- Rule chung và rule riêng mỗi engine phải được giữ tách biệt, tránh mất tính bổ trợ.
- Thay đổi cần preview, kiểm tra revision/drift, read-back và ghi nhận lỗi/khôi phục bù. Không được gọi sync xuyên hai engine là transaction nguyên tử.
- ClientID là định danh, không phải bằng chứng xác thực thiết bị.
- Quyết định kỹ thuật tạm thời: profile thiết bị áp dụng ở Sift, AGH dùng policy chung khi hop nội bộ dùng TCP. TCP không tự truyền ClientID gốc.
- Sift và AGH chết/chậm không được khiến DNS tự bypass policy tương ứng.
- Tốc độ phải được đo; benchmark loopback/debug không chứng minh năng lực của Northflank Free hoặc RTT từ mạng người dùng.
- Chưa chốt UI framework/visual direction. Control-plane hiện có Worker ESM và kiểm thử Node; không có giao diện đã hoàn thiện.

## Evidence on Hand

- `F:\dns\unified-dns\verification\pipeline-runtime-latest.json`: hai binary native thật, policy từng lớp, tải local và lỗi/recovery của AGH.
- `F:\dns\unified-dns\cloudflare\test`: luật sync, SQL, API, rollback bù và ranh giới không proxy DNS.
- `F:\dns\unified-dns\verification\source-roles.json`: baseline, patch và rollback source.
- Năng lực production, Linux images sửa, Cloudflare D1 deployment, dashboard và per-profile management chưa được chứng minh đầy đủ.

## Product Principles

- Giữ data plane ngắn, không phụ thuộc Cloudflare cho từng truy vấn DNS.
- Mất một lớp lọc phải lộ ra là lỗi, không âm thầm nới chính sách.
- Dữ liệu cấu hình có version và có thể khôi phục; sync không thay thế backup.
- Tách bằng chứng đã chạy khỏi thiết kế hoặc tính năng chưa triển khai.
