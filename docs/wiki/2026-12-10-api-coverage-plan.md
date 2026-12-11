# Kế hoạch cover API OpenProject v3 — bản nháp danh sách issue

Nguồn: spec stable tải ngày 2026-12-10, 349 endpoint / 61 nhóm. Đã phân vào 37 issue + 1 issue tổng. Nhóm chưa phân: không có.
Danh sách `operationId` từng endpoint sẽ nằm trong sổ coverage (W0), không lặp ở đây. Số endpoint mỗi issue gồm cả phần CLI đã làm; sổ coverage sẽ tách ra phần còn thiếu.

## W0 · Hạ tầng (0.7.0) — 7 endpoint

- **Sổ coverage `docs/api-coverage.yml` + script đối chiếu spec** — 7 endpoint (Root, Configuration, OpenAPI, Values)
- **Chốt an toàn hai mức + `CONFIRMATION_REQUIRED` (đổi wp/time/project delete)** — 0 endpoint
- **Mã lỗi `FEATURE_UNAVAILABLE`** — 0 endpoint
- **Skill: phần lệnh nguy hiểm + mã lỗi mới** — 0 endpoint

## W1 · Lõi work package (0.8.0) — 111 endpoint

- **Work packages: phần còn thiếu** — 34 endpoint (Work packages)
- **Relations** — 5 endpoint (Relations)
- **Activities / comments** — 8 endpoint (Activities)
- **Attachments ở mọi nơi + delete** — 15 endpoint (Attachments)
- **File links** — 4 endpoint (File links)
- **Reminders** — 3 endpoint (Reminders)
- **Versions + Categories CRUD** — 16 endpoint (Versions, Categories)
- **Time entries: phần còn thiếu** — 10 endpoint (Time entries, Time entry activities)
- **Sprints** — 3 endpoint (Sprints)
- **Notifications: phần còn thiếu** — 7 endpoint (Notifications)
- **Work schedule (ngày làm việc, ngày nghỉ)** — 6 endpoint (Work schedule)

## W2 · Cộng tác (0.8.2, rút gọn) — 57 endpoint

Ngày 2026-12-10 maintainer bỏ cả năm mục dưới đây (#93–#97 đóng, not planned). W2 chỉ còn ghi các endpoint này là `excluded` trong sổ coverage và sửa #117.

- **Meetings** — 31 endpoint (Meetings)
- **Recurring meetings** — 13 endpoint (Recurring meetings)
- **Documents** — 4 endpoint (Documents)
- **News** — 5 endpoint (News)
- **Wiki pages + Posts (forum)** — 4 endpoint (Wiki pages, Posts)

## W3 · Quản trị (0.9.0) — 67 endpoint

- **Users + preferences** — 11 endpoint (Users, User preferences)
- **Groups + Principals** — 6 endpoint (Groups, Principals)
- **Memberships + Roles + Actions & capabilities** — 16 endpoint (Memberships, Roles, Actions & capabilities)
- **Từ vựng instance: types, statuses, priorities, custom fields/options, help texts, labels** — 19 endpoint (Types, Statuses, Priorities, Custom fields, Custom options, Help texts, Labels)
- **Hourly rates + User working times** — 15 endpoint (Hourly rates, User working times)

## W4 · Project và view (0.10.0) — 59 endpoint

- **Projects + Workspaces + Project phases** — 26 endpoint (Projects, Workspaces, Project phases, Project phase definitions)
- **Queries: phần còn thiếu + columns/filters/operators/sort bys** — 24 endpoint (Queries, Query columns, Query filters, Query operators, Query sort bys, Query filter instance schema)
- **Views + Grids** — 9 endpoint (Views, Grids)

## W5 · Tích hợp Community (0.12.0) — 25 endpoint

Ngày 2026-12-10 maintainer bỏ cả W5 (#106–#109 đóng, not planned); các endpoint ghi `excluded` trong sổ coverage.

- **Storages (Nextcloud)** — 14 endpoint (Storages)
- **Repositories + Revisions** — 7 endpoint (Repositories, Revisions)
- **Budgets** — 2 endpoint (Budgets)
- **OAuth 2 (đọc)** — 2 endpoint (OAuth 2)

## W6 · Enterprise (0.11.0) — 23 endpoint, chỉ áp dụng cho instance có Enterprise token

- **Custom actions** — 2 endpoint (Custom actions)
- **Placeholder users** — 5 endpoint (Placeholder users)
- **Portfolios + Programs** — 10 endpoint (Portfolios, Programs)
- **AI text assistant** — 6 endpoint (AI)
- **Tuỳ chọn Enterprise trong endpoint Community** — internal comments, baseline cũ hơn hôm qua, storage OneDrive/SharePoint, custom field hierarchy/weighted items

Test Enterprise chạy trên instance của maintainer (có Enterprise token đang hoạt động): chỉ ghi dữ liệu trong một project sandbox được chỉ định, ngoài project đó chỉ đọc. Issue: #110–#114, tổng #77.
