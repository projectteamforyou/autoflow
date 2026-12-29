# AutoFlow — 인수인계 (새 채팅에서 이어서 작업용)

갱신: 2026-12-29 KST · 저장소 `projectteamforyou/autoflow`(구 `work517/autoflow`) · 기본 브랜치 `main` · 작업 브랜치 `claude/intelligent-maxwell-4kcv1b` · 최신 릴리스 1.6.0 (7-36)

## 1. 현재 배포 상태 (Windows·Android·웹 1.6.0, 7-36 참고) — 아래 표의 1.2.1 세부는 당시 기록
| 항목 | 값 |
|---|---|
| 사이트 (12개 언어, 710페이지 — 가이드 24·대체 프로그램 21 × 12개 언어 포함) | https://autoflowmacro.com |
| 웹 앱 (PWA) | https://autoflowmacro.com/app/ |
| 관리자 | https://autoflowmacro.com/app/#/admin (projectteamforyou@gmail.com + 설정 코드) |
| API | https://api.autoflowmacro.com (Railway `autoflow`/`api`, PostgreSQL) |
| Windows 1.2.1 (Azure 서명: PROJECTTEAMFORYOU, 회사 PC 러너 `runner_label: OFFICE`, 2026-11-27) | https://dl.autoflowmacro.com/windows/AutoFlow-Setup-x64.exe · `AutoFlow-x64.msi`(ko-KR) · `AutoFlow-x64-en-US.msi` · `AutoFlow-portable-x64.exe` |
| Android 1.2.1 (업로드 키 SHA-256 1fe265ee…; Play 프로덕션에 2026-11-27 13:12 KST 제출 → Google 심사 대기. 1.2.0은 versionCode 20) | https://dl.autoflowmacro.com/android/AutoFlow.apk |
| 버전 정보 | https://dl.autoflowmacro.com/latest.json |
| GitHub 릴리스 (보관용) | https://github.com/projectteamforyou/autoflow/releases/tag/v1.2.1 |
| Google Play 계정 (2026-11-09 이전됨) | 구 조직 계정 4800355049082027013(projectteamforyou@gmail.com) → **개인 계정 PROJECTTEAM FOR YOU, ID 5661763859416322517, 소유자 projectteamforyoudevelop@gmail.com**. 결제 프로필: 판매자 ID 442894745571811440 / 4307-3816-1623(이유상). 패키지명·App Signing·업로드 키 동일, 코드 변경 없음(7-7 참고) |
| Google Play | `com.projectteamforyou.autoflow` — 1.1.0이 **접근성 명시적 공개 누락으로 거부**(2026-10-20) → 1.1.2(versionCode 12)에 네이티브 공개 대화상자 추가, 프로덕션 트랙에 **저장만 됨**(거부 이후엔 API 자동 제출 불가). Console에서 접근성 API 선언 영상 링크 교체 + "검토를 위해 변경사항 보내기" 필요 |
| 접근성 시연 영상 (네이티브 공개 포함) | https://dl.autoflowmacro.com/play/autoflow-accessibility-demo-en.mp4 · `-ko.mp4` |
| 접근성 시연 영상 (실제 에뮬레이터 녹화) | https://github.com/work517/autoflow/releases/tag/play-demo-video |

## 2. 구조
```
packages/core   공용 엔진(TS): 스키마(34개 단계), 식 언어, 실행 엔진 v2(타임아웃·백오프·휴머나이즈·트레이스),
                Safety Score, 멀티 모니터(displays.ts)·Scenes(dHash), 요금 정책(plans), 홍보 문구(promo)
apps/web        React PWA — Stage(멀티 모니터), Admin(결제 키), Billing, 권한 카드(설정 맨 위)
apps/site       정적 사이트 생성기 (content/<lang>.ts, legal/*.ts), 고아 방지 조판(util.ts noOrphans)
apps/api        Hono API — billing(PortOne 팝업(PC)/redirect(모바일), PayPal redirect, 웹훅 없음), admin, stats
apps/desktop    Tauri 2 (Windows) + crates/engine (Rust)
apps/android    Capacitor 8 + Kotlin 엔진 (AccessibilityService)
scripts/        release/publish-r2.mjs, play/publish.mjs, play/demo-video.mjs, windows/*.ps1
```

## 3. 배포·릴리스 방법
- 사이트+앱: `VITE_BASE=/app/ pnpm --filter @autoflow/web build` → `SKIP_OG=1 pnpm --filter @autoflow/site build` →
  `cp -r apps/web/dist apps/site/dist/app` → `cd apps/site/dist && npx -y wrangler@3 pages deploy . --project-name autoflow --branch main --commit-dirty=true`
- API: push 후 Railway MCP `connect-service-source`(repo work517/autoflow, branch 위) 재실행.
- 태그 push 는 프록시가 막음 → **workflow_dispatch** 사용:
  - `windows.yml` inputs `version: X.Y.Z` → 서명·검증 후 GitHub Release vX.Y.Z
  - `android.yml` inputs `version`, `track` (none/internal/production), `status` → 서명 AAB/APK + Play 업로드 + Release
  - `play-demo-video.yml` inputs `languages`, `release_tag`
- R2 업로드: 릴리스 자산을 curl 로 받아 `npx -y wrangler@3 r2 object put autoflow-releases/<key> --file ...` (wrangler 3 은 `--remote` 없음),
  고정 주소(windows/…, android/AutoFlow.apk, latest.json) 갱신 후 zone 캐시 purge.

## 4. 비밀값 위치 (값은 문서에 쓰지 않음)
- GitHub Secrets: AZURE_CLIENT_ID/TENANT_ID/CLIENT_SECRET, ANDROID_KEYSTORE_BASE64/PASSWORD, ANDROID_KEY_ALIAS/PASSWORD, PLAY_SERVICE_ACCOUNT_JSON
- GitHub Variables: AZURE_SIGN_ENDPOINT/ACCOUNT(ultarineosigning)/PROFILE(ultarineo-public)
- Railway: SETTINGS_ENCRYPTION_KEY, ADMIN_EMAILS, ADMIN_SETUP_CODE, DATABASE_URL 등. RESEND_API_KEY·MAIL_FROM(2026-11-11 11:10 KST 등록, 발송 확인 — 7-6)
- Android 업로드 키: 사용자 PC `C:\keys\autoflow\autoflow-release.jks` (백업 필수)

## 5. 정책
- 라이선스 방식: 개인(개인의 비영리) 사용 무료. 그 밖의 모든 사용(업무·상업·단체·영리)은 2026-10-20 00:00(KST)부터 Business 라이선스 필요(₩9,900/월, ₩99,000/년, US$7.99/79.99, 1회 결제·자동 갱신 없음). 상수: `packages/core/src/plans.ts` `BUSINESS_FREE_UNTIL`
- 로컬 기능은 기술적 제한 없음(신의 기반). 유일한 기술적 게이트는 업무용 계정의 동기화 업로드 402 — 결제 수단(PortOne/PayPal)이 설정된 뒤에만 작동
- 결제 수단은 앱 언어로 고정: 한국어 → PortOne(원화), 그 밖의 언어 → PayPal(달러). 설정 화면에 전환 스위치 없음
- 라이선스 키 `AFB-XXXXX-XXXXX-XXXXX-XXXXX`(Crockford base32 + Luhn mod 32 검사 문자, `packages/core/src/license.ts`). DB에는 SHA-256 해시와 끝 4자리만 저장(`migrations/004_license_keys.sql`)
  - 결제 확정 시: 구매자 계정의 Business 기간 연장(기존) + 그 주문의 라이선스 키를 '구매자가 이미 등록함' 상태로 발급해 확정 응답에 한 번만 반환(라이선스 증빙 번호). 결제 1건 = 라이선스 1개
  - 다른 계정용(회사 → 직원 등): 관리자 페이지에서 키 발급(1~50개, 한 번만 표시, 복사/.txt 저장) → 사용자가 설정 › 요금제 및 결제에서 등록(`POST /v1/billing/redeem`, 1회만)
- 동기화: 업로드 전 암호화, 충돌 시 두 버전 보존, 데이터 볼모 없음
- 손해 배상 없음(§14), 관할 서울중앙지방법원

## 6. SEO·검색엔진
- 등록: Google Search Console, 네이버 서치어드바이저(메타 태그), Bing(`/BingSiteAuth.xml`), 다음. 사이트맵 `https://autoflowmacro.com/sitemap.xml`
- IndexNow: 키 파일 `apps/site/public/<key>.txt`, 배포 후 `NODE_USE_ENV_PROXY=1 node scripts/seo/indexnow.mjs`(전체) 또는 경로 지정
- 프로그래매틱 SEO: `apps/site/content/seo/<lang>.ts`(가이드 24·대체 21), 렌더러 `src/seo-pages.ts`. `pnpm --filter @autoflow/site verify` 로 제목·설명 길이/중복 검사

## 7. 2026-10-20 A–Z 점검에서 고친 것 (PR #8)
- 결제: PortOne 채널 키 불일치(테스트 채널) 거부·환불, PayPal 금액 불일치 환불, 대기 주문 '다시 확인', 결제 복귀 시 로그인 카드
- 엔진(TS·Rust·Kotlin 동기화): 대기 없는 루프에서도 정지, 표현식 비용 제한, range() 2^53 초과 거부, Safety Score(동적 URL·헤더 변수·내부망·파일 append/copy 확인)
- Windows: 눌린 키 해제·Halt 수식키 무시, 글라이드/이미지 검색 중단, Keyforge 반복 정지, UNC 경로·HTTP 리디렉션 차단, 클립보드 경계, 비상정지 키 검증
- 웹: Canvas 실시간 로그, 업데이트 알림 유지(12개 언어), 세션 토큰은 발급한 API 주소로만

## 7-1. 랜딩·다운로드 (PR #19)
- `/`(영어 x-default)는 저장된 언어(`af-lang`) → 브라우저 언어 순으로 `/<lang>/`에 바로 이동(인라인 스크립트, CSP 해시는 `build.ts`). 언어 선택기에 언어 이름 표시
- 히어로: 슬로건(`home.slogan`)과 마우스+키보드 칩(`home.inputs`) 12개 언어
- 줄바꿈: 짧은 블록은 `text-wrap: balance`(법률 문서 `.prose`만 pretty). 검사 `node apps/site/scripts/check-short-lines.cjs http://localhost:PORT` → 0건 유지
- 다운로드 리다이렉트 `/v1/stats/download/windows` → `…Setup-x64.exe?v=<latest.json 버전>`(브라우저 캐시의 옛 설치 파일 방지). 릴리스 후 `latest.json`만 갱신하면 됨

## 7-2. Play 접근성 정책·다운로드 선택 (PR #21–#24, 2026-10-24)
- `a11y/AccessibilityDisclosure.kt`: 닫을 수 없는 네이티브 공개 대화상자(12개 언어). 첫 실행 + 접근성 설정을 여는 모든 경로(`permission_request`, `open_settings`) 앞에서 표시. 접근하는 데이터(화면 동작·화면 내용·하드웨어 키·녹화 중 입력)·목적·기기 내 처리·미수집/미공유 명시, 동의/동의 안 함
- 시연 영상: `play-demo-video.yml`(languages en,ko) → R2 `play/autoflow-accessibility-demo-<lang>.mp4`
- `scripts/play/publish.mjs`: 거부 이후 `:validate`를 건너뛰고 `:commit?changesNotSentForReview=true` 로 저장 → Console에서 심사 제출
- 다운로드 선택 레이어: 사이트 모든 다운로드 버튼(`/v1/stats/download/*`, client.js의 `#dl-choice`)과 웹 앱(TrialBanner `DownloadButton`) → 개인용 무료 / 업무용은 `/app/#/business`(결제 후 라이선스 키·다운로드) / 라이선스 보유 시 다운로드
- 비공개 GitHub releases 링크는 사이트에서 제거

## 7-3. A–Z 재검수·편의 패치 (PR #26, 2026-11-01)
- 검수 방식: 사이트·웹 앱·API·엔진 4영역을 병렬로 읽고 85건 도출 → 가치 순으로 패치. 기준선: typecheck 통과, core 93·API 104·Rust 82 테스트 통과
- API: 미정산 주문 매시간 자동 대조(`reconcilePendingOrders`), 대기 주문 취소 `POST /v1/billing/orders/:id/cancel`·72h 만료·5건 제한, 로그인 잠금은 실패 시에만 소모(`peek`), sync `since` 오버플로 400, 통계 캐시 실제 동작 + `windowsVersion`(stale-while-revalidate, HEAD 미집계), 마이그레이션 `005_indexes.sql`. 테스트 111
- 웹 앱: 에디터·Keyforge 자동저장 언마운트 플러시(편집 유실 방지), 백업 복원이 Keyforge 프로필 포함 + 설정의 "백업 복원", 단계/플로우 삭제 Undo, Ctrl+Enter 실행, 팔레트 New flow/Run, 라이브러리 정렬·이름 바꾸기·카드 액션, 모바일 인스펙터/36px 터치/"더보기" 시트, API URL 검증, 빈 오류 토스트 수정. 번역 키 1351 × 12
- 엔진(3개 동일): 중첩 리스트 노드 예산(depth 64), Android Stop이 제스처 취소, confirm/pick 종료 시 완료, 공개 대화상자 요청 큐잉, Windows 패닉→failed/internal, 트리거 동기화 시 스케줄 상태 유지, OCR 중단 가능·캡처 16Mpx 제한, 정규식 미지원 기능 메시지 통일
- 사이트: `/<lang>/changelog/`(content/changelog.ts, 영어 단일 소스) 신설, Android CTA "APK", Windows 설치 3단계+SmartScreen, Android 요구사항, FAQ 3개, 다운로드 카드 최신 버전(`/v1/stats.windowsVersion`), 폰 헤더 다운로드 아이콘, 404 언어 링크, 인쇄 CSS, JSON-LD offers 2개(verify 스크립트도 갱신). 검사: `pnpm --filter @autoflow/site verify` 722페이지
- 새 페이지 추가 시: `PAGES`(config.ts)·모든 locale의 `nav.<id>`·`RENDER`·OG 이미지(SKIP_OG 없이 1회 빌드) 필요

## 7-4. 오류 로그·미구현 점검 (PR #28, 2026-11-03)
- 운영 API(Railway) 7일: 5xx 0건 / 19,084 요청. 4xx는 WordPress 스캐너 봇의 404(/wp/, /blog/ …)뿐. 마이그레이션 005·주문 정산 하우스키핑 정상 동작 확인
- CI 실패 3건 수정: `ubuntu-latest`→26.04로 Playwright/Chromium 설치 불가(주간 스모크·Site·스크린샷) → 모든 Linux 잡 `ubuntu-24.04` 고정; `cargo fmt` 차이; 회사 러너 디스크 부족 → Windows 잡에 디스크 가드(12 GB 미만이면 다른 작업 폴더 `target` 정리, 6 GB 미만 실패) + `CARGO_HOME` 미설정 PC는 `C:\Rust\cargo` 자동 감지 + rustup 없으면 curl.exe로 설치(PowerShell 5에서는 네이티브 stderr를 파이프하지 말 것)
- ~~GitHub 저장소에 `CLOUDFLARE_API_TOKEN` 시크릿이 없어 Site 워크플로의 배포 단계는 항상 skip~~ → **2026-11-19 19:30 KST 사용자가 `CLOUDFLARE_API_TOKEN`·`CLOUDFLARE_ACCOUNT_ID` 시크릿 등록** → 이후 main push(apps/site·apps/web·packages 변경)마다 자동 배포. 수동은 Actions → Site → Run workflow(MCP 연동 계정은 dispatch·rerun 403이라 사람이 눌러야 함). 이 세션 컨테이너에서 `wrangler pages deploy`는 불가: 환경 프록시가 api.cloudflare.com의 Authorization을 저장된 전체 토큰으로 바꿔 넣어 Pages 업로드용 JWT가 거부됨(8000013)
- **Android 화면 캡처 구현**(그동안 "Android에서는 사용 불가"였던 기능): `system/ScreenCapture.kt`(MediaProjection, 앱 시작마다 1회 동의) + `CaptureService`(FGS mediaProjection) → 픽셀 검사·waitForPixel·장면 해시·scene_capture·findImage/이미지 타깃(`run/ImageMatch.kt`, Rust NCC 포팅)·OCR(`run/TextRecognition.kt`, ML Kit v2 unbundled: Latin/ko/ja/zh). 권한 `screenCapture` 추가. 기능 매트릭스(TS·Rust·Kotlin) 화면 프로브 = Android "limited". 템플릿 idle-collect·stage-ready-clicker가 Android 대상에 포함
  - 참조 이미지는 `Android/data/com.projectteamforyou.autoflow/files/AutoFlow/images/<ref>.png` (앱 내 가져오기 UI는 아직 없음)
  - 미구현으로 남긴 것: Android 위치 트리거(권한 정책상 보류), Keyforge 출력/텍스트 확장(Android), OCR 언어 옵션(기기 로케일로 선택)
- Android 1.1.3 빌드 → GitHub Release v1.1.3 + R2 `android/AutoFlow.apk`(latest.json 갱신). Play 업로드는 1.1.2 심사 결과 확인 후 `android.yml` track=production version=1.1.3

## 7-5. Play 1.1.3 업로드 (PR #32, 2026-11-03)
- Play 1.1.2 승인됨(2026-10-24 제출 2 → 출시됨). 사이트·웹 앱에 Google Play 링크/배지(PR #30)
- 1.1.3은 `FOREGROUND_SERVICE_MEDIA_PROJECTION`이 새로 들어가 Play가 **Console의 "포그라운드 서비스 권한 → 미디어 프로젝션" 선언** 없이는 출시 배정을 거부(`403 You must let us know whether your app uses any Foreground Service permissions`). 그 선언 섹션은 **해당 권한이 든 번들이 Play에 올라간 뒤에만** 나타남
- 그래서 새 워크플로 **`play-upload.yml`**(수동, 재빌드 없음, 1분): `mode=upload`는 Android build 아티팩트의 서명 AAB를 트랙 없이 Play에 올림(`publish.mjs --upload-only`), `mode=submit`은 이미 올라간 versionCode를 트랙에 배정(`--submit`). 2026-11-03 18:21 versionCode 17 업로드 완료(run 41610291128)
- 선언은 2026-11-03 19:03 사용자가 Console에서 작성·검토 전송(제출 3, "검토 중"). **이 심사가 끝나야** `play-upload.yml` → `mode=submit, version_code=17, track=production, release_name="1.1.3 (17)"`가 통과함(심사 중에는 같은 403). 출시 노트 12개 언어는 `store/whatsnew/`에 1.1.3으로 갱신됨
- 다음 Android 릴리스부터 순서: `android.yml`(track=none) → 새 권한이 생겼으면 `play-upload.yml upload` → Console 선언 → `play-upload.yml submit`; 권한 변화가 없으면 `android.yml track=production`으로 한 번에
- **2026-11-06 보완(PR #34)**: 매시간 submit 재시도가 hosted 러너에서 64회 ≈ 80분을 써서(월 환산 ~720분 = 조직 2,000분의 36%) `play-upload.yml`을 **self-hosted Windows 러너 기본**(`runner` 입력: `self-hosted`|`hosted`)으로 옮김. 모든 `run:`이 `node …` 한 줄이라 PowerShell 5/bash 공통. 러너 PC가 전부 꺼져 있으면 잡은 대기(분 소모 없음, `concurrency`가 다음 dispatch 때 이전 대기 잡을 취소). `publish.mjs`: 선언 미작성/검토 중 403은 **exit 3**(`::notice` + 잡 요약 기록, 오류 두 번 출력 제거), `--aab-dir <폴더>`로 아티팩트 안의 .aab를 스스로 찾음
- **PR #35**: 첫 self-hosted 실행이 1초 만에 "성공"으로 끝났는데 출력이 없었음 → `publish.mjs`의 메인 모듈 판별 `import.meta.url === \`file://${process.argv[1]}\``가 Windows 경로(`D:\…`)와 절대 일치하지 않아 CLI가 아무것도 안 하고 exit 0. `pathToFileURL(resolve(argv[1])).href === import.meta.url`로 고침. 이후 run 42149461318(부산집 러너)에서 스크립트가 정상 실행되어 같은 403 + notice 확인
- 2026-11-03 19:41 KST부터 매시간 자동 submit 재시도 중(Claude 예약 작업 `Play 1.1.3 production submit (hourly until approved)`): 2026-11-10 21:18 KST까지 전부 같은 403 → Google의 제출 3 심사가 아직 열려 있음. 통과 시 예약 작업이 스스로 꺼지고 이 절에 제출 시각이 추가됨
- **2026-11-24 16:28 KST 제출 완료**(run 45348187162, hosted 러너 — self-hosted 러너 PC가 꺼져 있어 1분 과금). `validated`→`committed`, production versionCode 17 (1.1.3) → Google 심사 대기. 원인은 7-7 (a)대로 **개인 계정으로 이전되면서 포그라운드 서비스 선언이 비어 있었음**: 사용자가 11-24 Console 앱 콘텍츠에서 SPECIAL_USE(RunService)·MEDIA_PROJECTION(CaptureService) 두 항목을 작성해 검토 전송한 직후 403이 사라짐. 6시간 예약 작업은 비활성화. 다음 Android 릴리스는 7-5 순서대로(권한 변화 없으면 `android.yml track=production` 한 번에)
- 2026-11-09 15:19 ~ 11-10 12:14 KST 사이에는 다른 403 `The caller does not have permission`(POST /edits 자체가 거부)이 났음 = 서비스 계정이 Console 앱 권한을 잃은 상태. 11-10 13:13 KST 재시도부터 다시 선언 대기 403으로 돌아옴(Console에서 권한이 복구된 것으로 보임). 구분법: 선언 대기는 `:validate`/`commit`에서만 403, 권한 상실은 첫 `POST /edits`부터 403

## 7-7. Play 개발자 계정 이전 점검 (2026-11-11)
사용자 안내: 2026-11-09 앱이 조직 계정 → 개인 계정(ID 5661763859416322517)으로 이전됨. 7-5의 2026-11-09 15:19~11-10 12:14 KST `The caller does not have permission` 403이 바로 이 이전 구간(서비스 계정이 새 Console에 초대되기 전)이고, 11-10 13:13 KST부터 서비스 계정이 새 계정의 앱을 다시 읽음(`now: production · completed · 1.1.2 (12)`).
점검 결과(이 저장소 기준):
1. **Play Developer API 서비스 계정** — 새 Console에 이미 초대·반영됨(매시간 submit 재시도가 인증·조회 통과). 다음 403이 `:validate`에서만 나므로 권한은 정상. 할 일: 새 Console → 사용자 및 권한에서 `zumple-play-publisher@origma-509009.iam.gserviceaccount.com`에 "프로덕션으로 출시·테스트 트랙 출시·앱 버전 관리·스토어 등록정보 관리"가 다 있는지 한 번만 확인. 서버 영수증 검증은 없음(결제는 PortOne) → 해당 없음
2. **RTDN Pub/Sub** — 앱에 Google Play Billing 없음(`BillingClient` 미사용, 결제는 PortOne 웹) → 해당 없음
3. **AdMob/app-ads.txt** — 광고 SDK·광고 ID 없음(Manifest 주석 "No ads") → 해당 없음
4. **Firebase·GCP·Play Integrity** — 미사용(ML Kit는 Play services 번들, 계정 무관) → 해당 없음. 서비스 계정의 GCP 프로젝트(origma-509009)는 Play 계정과 연결 불필요(초대만으로 동작)
5. **스토어 등록정보 연락처** — `store/listing/*.json`에는 제목·설명만 있고 개발자 이름·이메일·웹사이트·개인정보처리방침 URL은 Console 계정 설정값 → 새 Console에서 확인 필요: 개발자 이름 `PROJECTTEAM FOR YOU`(기존 표기와 동일하게), 이메일 projectteamforyou@gmail.com, 웹사이트 https://autoflowmacro.com, 개인정보처리방침 https://autoflowmacro.com/ko/privacy/ (앱 콘텐츠 → 개인정보처리방침)
6. **앱 내 표기** — 웹/앱의 사업자 정보(`apps/web/src/pages/Settings.tsx` BusinessInfo)는 전자상거래법상 판매자(프로젝트팀포유, 495-25-02209) 표기로 Play 계정과 무관, 이메일도 projectteamforyou@gmail.com 유지 → 수정 없음. 사이트 저작권 "Projectteamforyou"·Windows 서명 "PROJECTTEAMFORYOU"도 그대로
7. **테스터 목록** — `android.yml`의 태그 push가 internal 트랙에 올리므로 internal 테스터 이메일 목록(이전 시 소실)을 새 Console → 테스트 → 내부 테스트에서 재등록(또는 공개 링크 재생성). alpha/beta 미사용
**주의 2건**: (a) 1.1.3의 포그라운드 서비스 선언(제출 3)은 **구 계정에서 11-03에 전송**했으므로 새 계정에는 "검토 중" 상태가 이어지지 않았을 수 있음 → 새 Console → 앱 콘텐츠 → 포그라운드 서비스 권한(미디어 프로젝션)이 비어 있으면 다시 작성 후 게시 개요에서 "검토를 위해 변경사항 전송". 이게 1.1.3 submit 403이 7일 넘게 이어지는 가장 유력한 원인. (b) 2023-11 이후 만든 **개인 계정은 프로덕션 액세스 권한(비공개 테스트 12명·14일)** 조건이 있음 — 이전된 앱은 이미 프로덕션 출시 상태라 보통 면제되지만, 새 Console 대시보드에 "프로덕션 액세스 권한 신청" 작업이 보이면 그것부터 처리해야 1.1.3 제출이 통과함

## 7-6. 운영 로그 점검 (2026-11-10)
- Railway `api`(배포 afcd6d1f, 2026-11-03 커밋 6baf27d) 120시간: 60,158 요청, **5xx 0건**, 4xx 701건. 4xx는 전부 (a) WordPress/.env/.git 스캐너 봇의 404(11-06 15시 UTC 한 시간에 194건 몰림, 전역 rate limit이 처리), (b) 크롤러의 `/robots.txt` 404(32건, 가장 잦은 단일 경로), (c) `POST /v1/stats/hit` 400 2건(4일간, 무시). 앱 로그 error 0건, warn은 `mail.disabled`·`mail.not_configured`뿐
- **메일 미설정**: Railway에 `RESEND_API_KEY`가 없어 `DisabledMailer`로 동작. 2026-11-04 07:22 KST 실제 가입 1건(auth.signup)의 인증 메일이 **버려짐**(`mail.not_configured tag=verify_email`). 비밀번호 찾기도 같은 상태로 조용히 아무것도 안 보냄. 할 일: Resend에서 `autoflowmacro.com` 도메인 인증 → Railway 변수 `RESEND_API_KEY`, `MAIL_FROM=AutoFlow <no-reply@autoflowmacro.com>` 등록 → 재배포. 그 전까지 관리자는 `ADMIN_SETUP_CODE`로 인증(web Admin 페이지), 일반 사용자는 Atlas 게시 불가(`ATLAS_REQUIRE_VERIFIED_EMAIL`)
- **2026-11-11 11:10 KST 해결**: 사용자가 Resend 도메인 인증 후 Railway에 `RESEND_API_KEY`·`MAIL_FROM` 등록 → 재배포(c9eec8bc)에서 `mail.disabled` 경고 사라짐, 비밀번호 재설정 메일 테스트 `mail.sent` 확인. 11-04 가입자는 앱 설정의 "인증 메일 다시 보내기"로 인증 가능
- 패치: API `GET /robots.txt` → `Disallow: /`(200, 하루 캐시; 크롤러 404 반복 제거). `MAIL_FROM` 기본값을 `no-reply@autoflow.app`(남의 도메인)에서 `no-reply@autoflowmacro.com`으로 교정 — 키만 넣고 MAIL_FROM을 빠뜨려도 Resend가 거부하지 않도록
- GitHub Actions: 11-03 이후 실패는 `Play upload` 시간별 재시도(선언 대기 403, 의도된 실패)와 `Android build` run 17(같은 403, 2026-11-03 production 트랙 시도)뿐. CI(주간 스모크 포함)·API·rust·Site 모두 성공. 사이트·API·`dl.autoflowmacro.com/latest.json`(1.1.2) 응답 정상
- **2026-11-15 13:40 KST 재점검(PR #40)**: Railway `api`(c9eec8bc) 48시간 17,533 요청, **5xx 0건**, 4xx 4건(`/.git/HEAD`·`/.git/config` 스캐너 404 등, 모두 0ms), 300ms 넘는 요청 0건, 앱 로그 warn/error 0건. 접근 로그의 96 %가 앱의 1분 하트비트(`POST /v1/stats/hit` 204, 열린 앱 7대 ≈ 시간당 420건)와 가동 감시 `GET /`(5분)여서 **빠르고 성공한 하트비트(`/v1/stats/hit`·`/v1/stats/leave`·`/`·`/health`, OPTIONS)는 debug 레벨로** 내림(`isRoutineHeartbeat`). 실패(≥300)·1초 이상은 그대로 info. 프로덕션 `LOG_LEVEL`은 info이므로 Railway 로그는 실제 트래픽·오류만 남음. Actions는 `Play upload` 시간별 403(의도된 실패) 외 전부 성공(CI 주간 스모크 11-09 성공)

## 7-8. KCP 실결제 시도 — 인증 오류·3017 팝업 차단 수정 (2026-11-19)
- 2026-11-19 사용자가 `/app/#/business`에서 ₩9,900 실결제 시도: KCP 창(iframe) → BC카드 선택 → 카드 인증 창 `spay.kcp.co.kr/cardPopupRedirect.do`가 **"신용카드 인증 오류 발생"**, 이어 KCP 본창이 **"[3017] 팝업 차단기능 혹은 팝업차단 프로그램이 동작중"**. 결제 미완료(PortOne 결제 생성 안 됨, 환불할 것 없음)
- 원인: 사이트 `_headers`의 `Cross-Origin-Opener-Policy: same-origin`이 `/app/*`에도 적용됨. KCP PC 결제창(iframe)은 카드사 인증(ISP/앱카드)을 **별도 창**으로 열고 `window.opener`로 결과를 돌려받는데, COOP `same-origin`이 그 opener를 끊어 인증 창이 "인증 오류"를 내고 KCP가 이를 팝업 차단(3017)으로 보고함. `windowType.pc`는 `IFRAME`이 맞음 — PortOne은 KCP PC에 `POPUP`/`REDIRECTION`을 지정하면 "PC환경에서 지원하지 않는 PG사 창 유형"으로 거절(사용자가 공유한 WindowLayout 실적용 가이드 `portone-kcp-iframe-guide-20261119`, display 저장소 PR #49 검증)
- 수정(`apps/site/src/assets.ts`, `/app/*`만): `! Cross-Origin-Opener-Policy` 후 `same-origin-allow-popups`(사이트 나머지는 `same-origin` 유지, COEP 없음이라 crossOriginIsolated 영향 없음); `! Permissions-Policy` 후 `payment=(self)`; `img-src`에 PG 도메인 추가. 웹: `Billing.tsx`에서 결제 섹션 마운트 시 PortOne SDK 선로딩(클릭 직후 창이 뜨도록). `windowType { pc: IFRAME, mobile: REDIRECTION }`·frame-src·form-action·connect-src·`style-src 'unsafe-inline'`·모바일 복귀(`/billing/return`)·대기 주문 '다시 확인'은 이미 가이드와 일치
- **사이트 배포가 필요**(헤더는 Cloudflare Pages `_headers`): Site 워크플로의 배포 단계는 `CLOUDFLARE_API_TOKEN` 시크릿이 없어 skip → 2장 수동 배포 명령으로 올린 뒤 Chrome 개발자도구 Network에서 `/app/` 응답 헤더 `cross-origin-opener-policy: same-origin-allow-popups` 확인 → `/app/#/business` 결제 → 카드 인증 창까지 진행되는지. 성공 시 PortOne 콘솔에서 취소(9. 남은 작업)

## 7-9. A–Z 전수 점검 — 엔진·아키텍처 업그레이드 (2026-11-24)
- 방식: 기준선 전부 통과 확인(core 94·API 113·Rust 37 테스트, 웹 i18n 1354키×11, 사이트 722페이지) → 네 영역(코어 TS+Kotlin / Rust+데스크톱 / API / 웹+사이트)을 병렬 정밀 감사해 52건 도출 → 실제 코드 경로를 확인한 뒤 가치 순으로 패치. 결과 기준선: core 147·API 114·Rust 84 테스트, 웹 3 테스트(신규), i18n 1374키×11
- **의존성 보안**: hono 4.13.13→4.13.21, @hono/node-server→1.19.19(취약점 8건 중 6건 해소; 남은 zod 메모리 고갈은 요청 본문 크기 제한으로 완화·v4 이행은 보류, node-server serveStatic은 미사용). Rust cookie·rustls-webpki·url·webpki-roots 패치 범프(`cargo audit` 취약점 0). `pnpm -r outdated`의 메이저(React 19, vite 8, vitest 5, zod 4, TypeScript 7)는 별도 작업으로 남김
- **API(결제)**: 앱에서 주문을 취소(또는 72h 만료)한 뒤 이미 열려 있던 PG 창에서 결제가 완료되면 `confirm`·매시간 정산이 그 주문도 공급자에 확인 → 금액 일치면 정산(라이선스 발급), 불일치면 환불. 환불 호출이 실패한 불일치 주문(`amount_mismatch`)은 정산 스위프가 성공할 때까지 재시도(`…_refunded`). PayPal `INSTRUMENT_DECLINED` 등은 402 `payment_declined`로 주문을 열어 둠(다른 결제 수단 재시도). 정산 스위프 단일 실행 보장(1시간 넘게 걸릴 수 있음). `issueKey` 재시도를 세이브포인트 안에서(기존엔 트랜잭션이 이미 중단돼 재시도 불가). 관리자 결제 설정 저장은 advisory lock으로 직렬화
- **API(기타)**: 마이그레이션 `006_device_fk_indexes.sql`(sessions/items.device_id 부분 인덱스 — 기기 삭제·계정 삭제 시 전체 스캔 제거), Atlas 신고는 이메일 인증 계정만(미인증 3계정으로 아무 템플릿이나 숨길 수 있었음), 익명 공유 기본 30일 만료(삭제 주체가 없음), `/health` DB ping 5초 캐시(rate limit 면제 경로), OpenAPI에 `/v1/me/admin-claim`·`/v1/stats/*`·`/robots.txt` 추가
- **엔진 3종 동일 규칙**(TS·Rust 반영, Kotlin은 같은 PR): `/`·`%` 결과 guard(NaN/Infinity 변수 유입 차단), 리스트 총 문자 16M 한도(`MAX_LIST_CHARS`; 값을 복사하는 Rust/Kotlin의 OOM 방지), 리스트→문자열 변환을 1MB 예산 안에서 생성, `==`/`contains`가 단계 예산(20,000) 소모, onError goto는 gotoStepId 필수, openUrl은 http(s)/mailto·http는 http(s)만, 숫자 변수 초기값이 숫자가 아니면 실행 시작 시 명확한 오류, 화면 좌표 확인에 pixelCheck/waitForPixel/pixel 조건/ocr 포함. **새 fixture `fixtures/engine/expressions.json`(52건, TS가 생성)**을 Rust `tests/expr.rs`·Kotlin `ExpressionFixtureTest`가 재생 → 식 언어 패리티가 CI로 고정됨
- **Rust 정규식 번역기**를 ECMAScript 방언에 맞춤: 클래스 안 `\w`·`\d`는 범위로(`[\w-.]`·`[a-\d]`의 `-`는 리터럴, Annex B), `.`이 `\r`·U+2028/2029 제외, `\s`는 ECMAScript 집합, `\0`=NUL, 수량자가 아닌 `{`는 리터럴, `[]`는 무매치·`[^]`는 전체, `\A` 등 식별 이스케이프는 글자 자체, `(?i)`·`a*+`·`\p`는 TS와 같은 메시지로 거절
- **Safety Score**: 클립보드 set·notify·confirm·http body에 `{{secret:}}`가 들어가면 확인 필요 항목 `risk.secretExposed`(12개 언어). **Lint**: 수식키 없는 전역 단축키(`a`, Space, Enter)는 오류 `lint.hotkeyNoModifier`(F1~F24 단독은 허용) — 데스크톱 `triggers_sync`도 같은 규칙으로 등록 거부(공유 플로우가 모든 앱의 `a`를 가로채는 문제). 긴급 정지를 바꾼 뒤 각 플로우의 기본 stop(Ctrl+Alt+Esc)이 첫 플로우에만 묶이고 나머지가 실패로 표시되던 문제 → 기본 stop은 추가 Halt로 유지
- **Windows 백엔드**: `key:"A"`가 Shift+a(소문자로 입력되던 문제), Halt가 예/아니오 질문 창을 실제로 닫음(MB_YESNO는 WM_CLOSE 무시 → WM_COMMAND IDNO), CapsLock 추적이 자동 반복·주입 입력에도 정확, http 단계가 link-local(169.254/16, fe80::/10, fd00:ec2::)을 호스트명 해석 후에도 거절(루프백·사설망은 Safety Score로 표시만). 이 세션에선 `rustup target add x86_64-pc-windows-msvc` 후 `cargo clippy --no-default-features --target x86_64-pc-windows-msvc`로 Windows 전용 코드까지 `-D warnings` 통과(ring은 교차 컴파일 불가라 `net` 기능 제외)
- **웹 앱**: 동기화가 데이터를 잃지 않음(Keyforge 프로필도 충돌 사본, 원격 삭제 vs 로컬 수정은 로컬 유지 후 재업로드, 끌어온 삭제가 원격 DELETE를 쏘지 않음; `sync.test.ts` 3건), 로그아웃·계정 삭제 시 `sync:state` 초기화(다른 계정이 리비전을 상속하던 문제), 401은 토큰을 실제로 보냈을 때만 세션 삭제, 결제 상태 새로고침이 결제 완료를 덮어쓰는 경쟁 제거, 복귀 URL `message` 비표시(코드→i18n), 건너뛰기 링크·모달 포커스·표 머리글·listbox 접근성, 하드코딩 영어 제거, 사이트의 `af-lang` 언어 선택 승계, 사이트 `md()` 링크 href 이스케이프·스킴 제한
- **보류/주의**: 단계별 `stepTimeoutMs`가 Windows의 블로킹 액션(window 대기·findImage·http·confirm)을 중단시키지 못함(TS는 AbortSignal) — 백엔드에 deadline 전달 설계 필요. 데스크톱 크레이트는 이 컨테이너에서 Windows 타깃 `cargo check`가 ring 때문에 끝까지 가지 않으므로 PR의 rust.yml Windows 잡으로 확인. 웹 PWA 메인 번들 755 kB(페이지 lazy 분할 후보)

## 7-10. 1.2.0 — 기능·인터페이스 보강 릴리스 (PR #45, 2026-11-25)
- 방식: 웹·네이티브 두 갈래 공백 분석("프로그램 본질인데 없던 것") → 영역별 구현 → 통합 → 독립 재검토 2회(네이티브 5건, 웹 차단 1건+8건 모두 수정) → 실제 브라우저 E2E 22구간(`node apps/web/scripts/smoke.mjs`, `SMOKE_SHOTS=<dir>`로 스크린샷). 기준선: core 147·API 114·Rust 90·웹 123 테스트(20파일), i18n 1553키×11, PWA precache 54
- **편집기**: 세션 전체 실행 취소/다시 실행(`lib/history.ts`), 아무 단계에서나 실행·한 단계만 실행(`lib/partialRun.ts`; 네이티브엔 `run_start {transient:true}` → 트리거용 라이브러리 사본·승인 기록을 건드리지 않음), 단계 복사/붙여넣기, group/loop/try로 감싸기, 접기, 단축키 표(`?`), 단계별 시간 제한·재시도 정책 UI, "단계로 이동"은 목록 선택, 실패 단계로 가는 딥링크(`#/flows/<id>?step=`)
- **라이브러리**: 폴더, 다중 선택 일괄 이동/태그/내보내기/삭제, 마지막 실행순 정렬, 단계 내용 검색, .json 끌어다 놓기 가져오기(검토 화면 `ImportReview`, 같은 id는 "교체/둘 다 유지")
- **트리거**: 설정을 지우지 않고 끄기(`settings.pausedTriggers`), 두 플로우가 같은 단축키를 쓰면 표시, 등록 실패 사유 표시(`TriggerBadge`)
- **실행 기록**: 단계별로 접힌 트레이스·소요 시간·가장 느린 단계(`lib/runTrace.ts`), 검색, 다시 실행, 내보내기
- **비밀값 관리자**(설정): `{{secret:name}}` 값 저장(Windows/Android는 시스템 키 저장소), 어느 플로우가 쓰는지·이 기기에 없는 값 표시
- **백업**: `autoflow.backup` 한 형식(플로우·Keyforge·설정), 복원 시 폴더·즐겨찾기·중단점·꺼 둔 트리거 유지. 저장 검증(`saveFlow`가 `parseFlow` 통과분만 저장), 읽을 수 없는 저장분은 지우지 않고 `unreadable`로 보관 + "내보내기" 토스트
- **네이티브 브리지 추가**(`packages/core/src/bridge.ts`): `image_import/list/delete`, `windows_list`, `apps_list`, `open_settings: exactAlarm`, `run_start.transient`
- **Windows**: 단계 시간 제한이 블로킹 대기(창·이미지·OCR·HTTP·질문)를 실제로 끊음(`RunControl::arm_deadline`; `uia::find_element`만 미포함), 위험 단계 승인을 기억(`approvals.rs` — 단계+변수 해시)해 예약·단축키 실행 허용, 트리거 실행 실패 알림(10분 제한, 사용자가 거절한 경우 제외), 참조 이미지 가져오기(4096px 한도, Windows 장치명 거부), 창 목록
- **Android**: 참조 이미지 가져오기(2048px 한도·OOM 방어), 앱 목록, 트리거 실행 실패 알림, 예약 실행을 expedited work로(재시도 시 중복 실행 방지), 실행 알림에 현재 단계. **새 `<uses-permission>` 없음**(Play 선언 추가 불필요)
- **웹 기타**: 화면별 lazy 로딩(시작 번들 755→535 kB) + 화면 단위 ErrorBoundary, 새 버전 안내(PWA), 상단 바가 1280–1536px에서 겹치고 휴대폰에서 Run이 화면 밖으로 나가던 문제 수정
- **검증 한계(정직하게)**: Windows 트레이·알림·이미지 가져오기와 Android 런타임 동작은 컴파일·단위 테스트까지만(실기기 미실행). Android WebView에서 백업 파일 내려받기(blob)는 기존 방식 그대로라 미확인
- **릴리스(2026-11-25 완료)**: PR #45 병합(main 26567c6, 13:59 KST) → Site·API·CI·rust 워크플로 통과, 사이트 changelog·`/app/`(lazy 청크 43개, Settings 청크에 1.2.0) 반영 확인, API `/health` 200
  - **Android**: `android.yml` run 45550497317(version 1.2.0, track production) 성공 — versionCode 20 업로드, 12개 언어 문구·이미지, `track production: completed` → `committed`(14:15 KST). 새 권한 없음. 심사 결과는 Console에서 확인
  - **Windows**: 첫 두 번(run 45550493450)은 러너 `FELIXLEE`에서 `light.exe LGHT0217 … The Windows Installer Service could not be accessed`로 실패 — 회사 러너가 LocalSystem이 아니라 `ghrunner` 계정으로 돌고 있었음. **PR #46**: LocalSystem이 아닐 때만 Tauri의 WiX 폴더(`%LOCALAPPDATA%\tauri\WixTools314`)의 `light.exe`를 `-sval`을 붙여 넘기는 작은 전달 프로그램(csc로 빌드, 원본은 `light-real.exe`)으로 바꿔 ICE 검증을 건너뜀(LocalSystem이면 기존대로 전체 ICE). `setup-node`의 `cache: pnpm` 제거(self-hosted에서 post 단계가 완성된 빌드를 실패 처리). 시험 빌드 run 45553133695(FELIXLEE-2)에서 MSI 2종 서명·검증 확인 → main 1892a22에서 run 45554470570 성공(14:40 KST), GitHub Release v1.2.0에 setup.exe·MSI(en-US, ko-KR)·portable.exe 첨부
  - **R2 미러**: 이 컨테이너에서 `publish-r2.mjs`는 GitHub API 단계에서 막힘(저장소 이름 변경 리다이렉트가 숫자 ID 경로라 프록시가 거부). 저장소가 public이라 `https://github.com/projectteamforyou/autoflow/releases/download/v1.2.0/<파일>`을 curl로 받아(8개, `SHA256SUMS*.txt`와 일치 확인) 같은 규칙으로 `wrangler@3 r2 object put` → `releases/v1.2.0/*`, 고정 주소 4개, `latest.json`(1.2.0). 실제 주소에서 내려받은 4개 파일의 SHA-256이 릴리스와 일치(setup 976feaea…, msi d250ea7e…, portable b93287c7…, apk db0efd43…)

## 7-11. 1.2.0 출시 후 A–Z 감사 (PR #48, 2026-11-27)
- 방식: 운영 확인(API 60시간 63,089건 중 5xx 0건, 4xx는 스캐너 404·클라이언트 종료 499) → 세 갈래 읽기 전용 감사(웹+코어 / Rust+데스크톱+Android / API+사이트+릴리스 자동화)에서 **재현된 것만** 수정 → 영역별 회귀 테스트. 기준선: core 153 · web 139(22파일) · API 124 · Rust 93 · Kotlin 엔진 60, 브라우저 E2E 22구간
- **차단급 — "다른 플로우 실행"으로 부른 플로우가 위험 승인 없이 실행됨**(세 엔진 공통): A(runFlow→B)를 예약·단축키로 돌리면 B의 `http POST {{secret:}}`·파일 쓰기가 승인 없이 실행됐음. 세 엔진 모두 호출 가능한 플로우의 단계를 합쳐 위험을 판정(`analyzeRiskWithCalls` / `analyze_risk_with_calls`, 방문 집합·깊이 8·모르는 id 건너뜀). 데스크톱 승인 해시(`approvals::steps_hash(flow, library)`)는 호출되는 플로우까지 포함 → B를 고치면 다시 물음(호출이 없는 플로우의 기존 승인은 그대로)
- **네이티브가 호출 대상 플로우를 모르던 문제**: 웹은 트리거가 걸린 플로우만 `triggers_sync`로 보냈기 때문에, 예약 A → 수동 B는 B를 네이티브에서 한 번도 실행한 적이 없으면 `flow "B" not found`. 브리지에 `library?: Flow[]`(run_start·triggers_sync) 추가, 웹이 `calledFlows()`로 호출 대상을 함께 보냄. Android는 triggers.json에 `library`를 같이 저장(프로세스 재시작 후에도 해석)
- **runFlow 변수**: 호출된 플로우가 선언한 변수 중 아직 없는 것만 실행 시작 때와 같은 규칙으로 초기화(호출자 값 우선, 입력값은 호출자에만 적용) — 세 엔진 동일
- **동기화 데이터 손실 3건**(웹): 일괄 삭제→되돌리기→동기화 시 다시 삭제(DELETE 경쟁 → 큐로 직렬화), 잠금 상태에서 한 삭제가 서버에 안 감(다음 동기화가 전송; 읽지 못한 저장 플로우는 삭제로 보지 않음), 내려받기가 이 기기의 폴더·즐겨찾기를 덮어씀. 서버 쪽은 이미 삭제된 항목의 DELETE가 If-Match와 무관하게 200
- **웹 편집기**: 대화상자 뒤에서 Ctrl+Enter/Ctrl+S 동작(데스크톱에선 실제 매크로 시작), 단축키 캡처가 글자·숫자의 Shift를 버림(Ctrl+Shift+K→Ctrl+K), 입력이 안 되던 필드(HTTP 헤더·태그·실행 인자·숫자 변수·음수; `components/DraftInput.tsx`), 숫자 필드 스키마 범위 보정, 감싸기 후 "단계로 이동" 대상 보정, 꺼 둔 트리거 플로우의 복제·충돌 사본이 켜진 채 생김, Easy 모드가 Pro 데이터(라벨·시간 제한·오류 정책·중단점·비활성 단계)를 말없이 버림 → 그런 플로우는 Pro로만 열림, 드롭 영역 밖에 파일을 놓으면 앱이 그 파일로 바뀜(창 단위 가드), 라이브러리 로드 전 빈 `triggers_sync`
- **API**: `PUBLIC_APP_URL` 기본값이 `/app` 없는 도메인이라 인증·재설정·공유 링크가 404(실서버에서 확인) → 기본값 `https://autoflowmacro.com/app` + 사이트 `_redirects`에 `/verify-email`·`/reset-password`·`/s/*` 302(이미 보낸 링크도 열림; **Railway에 `PUBLIC_APP_URL`을 따로 넣어 두었다면 `/app` 포함인지 확인**). NUL·짝 없는 서러게이트 입력이 500 → 400, 계정별 로그인 제한이 동시 요청으로 우회됨, 관리자가 내린 템플릿을 작성자가 지우고 같은 내용 재게시, 비밀번호 변경 후에도 예전 재설정 링크 유효, ADMIN_EMAILS 운영자가 검수 대상 템플릿을 못 엶, Atlas 검색 끝 페이지 total 0
- **공유**: 장면 썸네일(작성자 화면 조각)을 공유·내보내기에서 제거(32개면 공유/Atlas 크기 한도 초과이기도 했음)
- **데스크톱**: 모니터 식별이 동기 명령에서 창 생성(Windows 교착 가능) → async, 종료 시 실행 스레드를 최대 1초 기다려 눌린 키·버튼 해제, 중지 직후 질문 창이 남는 경쟁
- **Android**: 단계 시간 제한이 진행 중 제스처를 취소, 실행 알림이 첫 단계·일시정지를 놓치던 스로틀, 재시작된 예약 워커가 다음 회차를 보장, triggers.json 원자적 쓰기, 참조 이미지 Windows 장치명 거부·잘린 PNG 거부, 긴 연산자 사슬 StackOverflow(Kotlin 평가기 반복화). 새 권한·의존성 없음
- **릴리스 자동화**: `publish-r2.mjs --from-public`(GitHub 토큰·API 없이 릴리스의 SHA256SUMS로 목록·체크섬 검증; 이 컨테이너에선 `NODE_USE_ENV_PROXY=1` 필요), `--dry-run`, 별칭당 파일 1개(en-US MSI는 `windows/AutoFlow-x64-en-US.msi`, 겹치면 오류), 기본 저장소명 projectteamforyou/autoflow. `windows.yml` light.exe 전달 프로그램: 모든 WiX 폴더 처리·자기 식별(제품명)·재귀 방지·원본 누락 시 폴더 제거(다음 Windows 빌드에서 실검증 필요). PowerShell `throw \"…\"` 오타, Play 버전 코드는 환경 변수(`PLAY_VERSION_CODE`)
- **1.2.1 릴리스(2026-11-27 완료)**: PR #48 병합(main d92d953, 12:55 KST) → CI·rust·API·Site 통과. 실서버 확인: `/verify-email`·`/reset-password`·`/s/*` 302 → `/app/…`, changelog·`/app/` 1.2.1, API `/health` 200, `?q=%00` 400
  - Windows: `windows.yml` run 45936978866(version 1.2.1, OFFICE) 성공 — 강화한 light.exe 전달 단계가 실제 러너에서 통과
  - Android: `android.yml` run 45936982272(version 1.2.1, production) 성공 — `track production: completed` → `committed`(13:12 KST). 심사 결과는 Console에서 확인
  - R2: `NODE_USE_ENV_PROXY=1 node scripts/release/publish-r2.mjs v1.2.1 --from-public --published-at 2026-11-27T04:13:06Z`(먼저 `--dry-run`) → `latest.json` 1.2.1, 고정 주소 5개(en-US MSI 별칭 추가)를 실제로 내려받아 SHA-256 일치 확인(setup c1e7164f…, msi-ko 84d1a869…, msi-en a42b583a…, portable 1fafcbab…, apk 3ea43ab4…)
- **검증 한계**: Windows 전용 코드(질문 창 경쟁·종료 대기·async 명령)와 Android 앱 모듈은 컴파일·정적 검사까지만. 워크플로 변경은 다음 실행에서 확인
- **남긴 것(결정 필요/후속)**: ① ~~Android 트리거 실행 항상 승인~~ → 7-12에서 플로우별 저장 승인으로 변경 ② 일시정지 시간이 단계 시간 제한·최대 실행 시간에 포함됨(세 엔진 동일 동작) ③ 데스크톱 라이브러리는 삭제된 플로우를 재시작 전까지 기억 ④ Atlas: 검수 대기·숨김 상태 템플릿도 작성자 삭제 후 재게시 가능 ⑤ 가입 409 `email_taken`(주소 존재 노출) ⑥ Rust 정규식·서러게이트 등 표현식 방언 차이 몇 건 ⑦ Cloudflare 이메일 난독화가 약관·방침의 mailto를 가림(대시보드에서 끄기) ⑧ Site PR의 OG 렌더 비용(verify-seo가 이미지를 요구해 그대로 둠)

## 7-12. Android 플로우별 위험 승인 저장 (2026-11-28, 1.2.2로 릴리스)
- 사용자 결정(2026-11-28): Android도 Windows처럼 플로우별 승인을 저장. 이전에는 `RunManager.startFromTrigger`가 모든 트리거 실행에 `approvedRisk = true`(트리거를 켠 것이 곧 승인)
- 엔진 `Approvals.kt`(순수): `stepsHash(flow, resolveFlow)` = 플로우의 원본 JSON에서 steps·variables + "다른 플로우 실행"으로 닿는 플로우들(id 순, 비활성 호출 제외, 순환 안전)의 steps·variables를 **키 정렬한 JSON**으로 SHA-256. 이름·트리거 변경은 승인 유지, 단계·변수·호출되는 플로우 변경은 재승인. 원본 JSON이 없으면 승인 없음. 테스트 `ApprovalsTest` 5건(엔진 65건)
- 앱 `run/ApprovalStore.kt`: SharedPreferences `autoflow.approvals`(flow id → hash). 앱에서 실행해 사전 확인에서 승인하면 저장(드라이런·`transient` 실행 제외). 트리거 실행은 저장된 해시가 지금 해시와 같을 때만 위험 단계 진행, 아니면 엔진이 "risky steps were not approved — run this flow once from the app…"로 실패 → 실패 알림
- `run_start`의 `transient`를 Android도 읽음(그동안 무시됨): 임시 변형은 트리거용 라이브러리 사본을 바꾸지 않고 승인도 저장하지 않음. 앱에서 시작한 일반 실행은 라이브러리 사본을 갱신(데스크톱과 동일)
- **배포 시 영향**: 기존 Android 사용자의 위험 단계가 있는 예약·단축키 플로우는 업데이트 후 첫 트리거 실행이 실패 알림을 띄움 → 앱에서 한 번 실행·승인하면 이후 자동 실행. 위험 단계가 없는 플로우는 영향 없음. 릴리스 노트에 안내 필요
- 앱 모듈은 이 환경에서 컴파일 불가 → `android.yml`(track none)으로 확인
- **1.2.2 릴리스(2026-11-28)**: Android `committed 15224016940598889328`(09:52:54 UTC, run 46131264573, production 심사 대기) · Windows run 46138636351(main e1df921, 11:10~11:25 UTC, 집 PC 러너, 서명·검증 통과) · R2 `--from-public` 미러, `latest.json` 1.2.2·고정 주소 5개 실제 다운로드 SHA-256 일치 · 사이트 `/ko|en/changelog` 1.2.2 표시
- **집 PC 러너 WiX 사건**: `%LOCALAPPDATA%\tauri\WixTools314`는 계정의 모든 저장소가 함께 씀. 다른 저장소의 포워더(`light-sval.rs`)가 `light.exe` 자리에 있었고, 이전 단계가 그것을 진짜 linker로 보고 `light-real.exe`를 덮어써 자기 자신을 재귀 호출(os error 206)로 1.2.2 첫 빌드 실패(run 46132633951). PR #51: 버전 정보가 "Windows Installer XML"인 파일만 진짜로 인정, 없으면 공식 WiX 3.14.1 zip(SHA-256 검증)으로 복구 후 포워더 설치. 집 PC의 다른 저장소 Windows 빌드는 이제 우리 포워더(-sval 추가, 재귀 방지)를 거치므로 그쪽 빌드 1회 확인 권장
- 회사 PC 러너는 토요일에 꺼져 있어 `runner_label: OFFICE` 실행이 대기만 함 → 라벨 없이 재실행(집 PC 디스크는 이번엔 여유 있었음)

## 7-13. 1.2.2 이후 A–Z 재감사 → 1.2.3 (2026-11-30)
- 4개 영역 병렬 감사(웹·core / API·사이트·스크립트·워크플로 / Rust·데스크톱 / Android), 결과를 직접 재검증 후 반영
- **Android**: 15분 미만 정확 알람 예약이 `triggers_sync`(편집 800 ms 후)와 프로세스 시작마다 "지금+간격"으로 다시 잡혀 실행되지 않을 수 있던 문제(`restoring` 플래그, 저장된 다음 시각 유지) · 정확 알람 없는 cron의 지연 워커가 자기 자신을 REPLACE로 취소하던 문제(`handOff`) · Wi-Fi 연결 중 앱 시작 시 `wifiConnected` 오발 · Halt 버튼이 숨겨진 동안 취소 터치가 아래 앱에 닿던 문제 · 드라이런 픽셀/장면·파일 복사/이동
- **웹·core**: 네이티브 실행의 초기 이벤트(짧은 흐름은 `runEnded`까지) 유실 → 미할당 runId 버퍼 후 재생 · 서버가 거부한 항목 하나(413/quota)가 동기화 전체를 중단 → 계속 진행 후 보고 · 목록 변수 초기값을 배열로 저장, 타입 변경 시 맞지 않는 값 제거, 불리언 Yes/No · Safety 배지가 호출 흐름 위험 포함(`analyzeRiskWithCalls`) · 샌드박스 파일 copy/move · 공유 시 drag의 이미지 참조 제거
- **Rust/Windows**: IPv4-mapped IPv6 link-local 차단 · UIA 요소 찾기가 중지·단계 시간 제한을 따름(§9 항목 해결) · 지역 없는 이미지 찾기가 16 Mpx 초과 데스크톱에서 모니터별 검색
- **워크플로·사이트**: 릴리스 실행은 X.Y.Z 필수(`v` 접두사 허용, "vdev" 릴리스 방지), 입력은 env로 전달 · site 빌드 `VITE_API_URL` · 개인정보처리방침에 Resend 추가(12개 언어, 최종 수정 2026-11-29)
- **남긴 것(결정/후속)**: ① 호출된 흐름 안의 `onError: goto`가 호출자 최상위를 찾고, `break`가 호출자 반복을 빠져나감(세 엔진 동일 — 바꾸려면 세 엔진 함께) ② 공유 링크로 가져온 흐름의 트리거가 바로 켜짐(검토 화면에 "무인 실행" 표시) ③ Android `BootReceiver`가 자동 시작 꺼짐이어도 예약 재설정 ④ DNS 재바인딩(검사 후 재해석) ⑤ UIA 알 수 없는 role 무시 ⑥ 서명 사용자 공유 만료·개수 제한 없음 ⑦ PayPal 재시도 Request-Id·401 토큰 캐시 ⑧ 사용된/만료 메일 토큰 정리 없음
- **1.2.3 릴리스(2026-11-30)**: PR #53 병합(main 4a138be) · Android `committed 16285770228591916195`(versionCode 25, 00:41:08 UTC, production 심사 대기 — 앱 모듈 변경은 이 빌드에서 처음 컴파일, 통과) · Windows run 46328745793(회사 PC `FELIXLEE-see`, 서명·검증 통과) · R2 `--from-public` 미러, `latest.json` 1.2.3·고정 주소 5개 실제 다운로드 SHA-256 일치 · 사이트 changelog 1.2.3, 개인정보처리방침 Resend 반영
- 검증: core 156, web 144(+i18n 1553, smoke 22), API 124, site 722쪽 verify-seo, engine 94 + clippy(Linux·windows-msvc), Kotlin engine 65. Android 앱 모듈은 `android.yml`로 컴파일 확인

## 7-14. 로그 점검 + Windows 창 동작(닫기·항상 위·트레이) → 1.2.4 (2026-12-02)
- **로그 점검**: Railway API 7일 293k 요청, 5xx 0건. 4xx는 `.env`·`.git`·키 파일을 찾는 스캐너 봇뿐(robots·전역 rate limit으로 충분). `/v1/stats/hit` 499 1건(클라이언트가 69초 뒤 끊음, 서버 문제 아님)
- **Windows 창 동작**(`apps/desktop/src-tauri/src/window_prefs.rs` 신규, `<app data>/window.json`에 저장 → 웹이 뜨기 전부터 적용)
  - 닫기(X): 설정 → 창에서 "트레이에서 계속 실행"(기본) / "AutoFlow 종료". 트레이로 처음 닫을 때 한 번만 "계속 실행 중" 알림
  - 항상 위: 상단 바 고정 버튼(📌, Windows 앱에서만) · 설정 → 창 · 트레이 체크 메뉴, 재시작 후에도 유지
  - 최소화하면 트레이로(선택), 트레이 왼쪽 클릭 = 보이기/숨기기 전환, 트레이 메뉴(보이기/숨기기·항상 위·모두 중지·종료)가 앱 언어로 표시(`window_prefs_set`의 `labels`)
  - 브리지: `window_prefs_get` / `window_prefs_set`, 이벤트 `{ kind: "windowPrefs" }`(트레이에서 바꾼 값을 웹이 따라감). 새 i18n 키 17개 × 12개 언어
- smoke 9번(백업) 경합 수정: 폴더 필터 적용 전 첫 프레임에서 카드 수를 세던 테스트 → 필터 결과를 기다림
- 검증: core 156, web 147(+windowPrefs 3), i18n, smoke 3회 연속 OK, desktop clippy(windows-msvc) `-D warnings`, `window_prefs` 단위 테스트 5
- **세션 제약**: 이 세션은 GitHub API(PR·병합·workflow 실행)가 막힘(저장소 이전 `work517/autoflow` → `projectteamforyou/autoflow`, 내장 GitHub MCP 종료). 새 세션을 `projectteamforyou/autoflow`로 시작하면 해결
- **1.2.4 릴리스(2026-12-02)**: PR #55 병합(main d263fca) · Windows run 46805782479(집 PC `부산집업무용`, 서명·검증 통과, 04:13 UTC) · Android run 46805785516(track none, APK만 릴리스 첨부, release-apk 04:00:09 UTC) · R2 `--from-public --published-at 2026-12-02T04:00:09Z`, `latest.json` 1.2.4·고정 주소 5개 실제 다운로드 SHA-256 일치 · 사이트 /ko/changelog 1.2.4 확인 · R2 첫 실행은 깨진 npx 캐시(`rollup-plugin-node-polyfills` 없음)로 실패 → `~/.npm/_npx/<해시>` 삭제 후 재실행 성공
- **병합 후 rust 워크플로 실패 → 수정**: Windows 러너(`부산집업무용-2`)에서 `pauses_and_resumes`가 10 ms 고정 대기 후 pause를 불러, 실행 스레드가 아직 `Idle`이라 pause가 무시됨(엔진 의도대로 "실행 중일 때만"). 테스트에 `wait_until`(최대 2초 상태 폴링)을 두고 pause·countdown 테스트 3곳을 바꿈. 엔진 코드는 그대로. 부하(yes×2·nproc) 중 40회·일반 30회 반복 통과

## 7-15. 사용자 관점 오류·불편 전수 점검 → 1.2.5 (2026-12-03)
- **Web 공통**: API·네트워크 오류를 코드 대신 상황별 안내 문구로 표시(`apps/web/src/lib/errorText.ts`, 새 키 31개 × 12개 언어). `(e as Error).message` 직접 노출을 전 페이지에서 `errorText(e)`로 교체, Tauri `invoke`의 문자열 거부도 Error로 감쌈
- **결제**: 결제 확정 전에 usageType을 business로 바꾸던 것 제거(정산 `settle()`에서 전환), 취소·실패한 주문은 `POST /v1/billing/orders/:id/cancel`로 정리, 주문 목록에 취소 버튼, `payment_not_completed`는 최대 5회 재확인(`confirmWithRetry`), 개인 계정도 결제 가능(409 제거)
- **계정**: 인증 메일 재발송(설정 → 계정), 인증 링크를 두 번 열어도 성공, 재설정 링크는 실제로 바뀔 때까지 유효(다른 링크 무효화는 성공 후), 잘못된 새 비밀번호는 같은 창에서 다시 입력, 오프라인이면 저장된 계정 표시, 서버에 세션이 없으면 동기화 상태 정리
- **입력·데이터**: `NumberInput`(범위 밖·반쯤 입력한 값 저장 안 함)을 편집기·설정 전체에 적용, Keyforge 잘못된 프로필 자동 저장 안 함, 공유 링크 → 온보딩 → 원래 페이지, 백업 복원 시 건너뛴 항목 경고, IndexedDB 쓰기는 트랜잭션 완료 후 resolve, 언어 파일 로드 실패 시 현재 언어 유지 + 안내, 복사본·충돌 이름 번역
- **Windows**: 시작 실패 시 WebView2 안내 MessageBox(en/ko), 트레이 아이콘 생성 실패해도 앱 계속(닫기=종료로 대체), `autostart_get`으로 실제 시작 프로그램 등록 상태 표시, 업데이트 확인 실패 시 30분 뒤·온라인 복귀 시 재시도, 실행 중 12시간마다 재확인
- **Android**: 뒤로 버튼(열린 대화상자 닫기 → 이전 화면 → 종료, `window.__afBack`), `file_save`(백업·내보내기·로그를 공유 시트로, FileProvider `cache/shared`), WebView 렌더러 종료 시 화면 재생성(1분 안에 반복되면 종료), `minWebViewVersion 94` + `webview-update.html`(오래된 WebView·로드 실패 시 업데이트 안내), 상태 표시줄 safe-area(`#root` 상단 여백 등), 정확 알람 권한 변경 후 같은 예약 2회 실행 방지, `autostart_get`(기본값은 켜짐인데 화면은 꺼짐으로 보이던 불일치)
- 검증: core 156, web 147, api 125, `i18n:check`, web/site 타입 검사, PR #57 CI·API·Site·rust(Windows `FELIXLEE` clippy) 통과, Android 에뮬레이터 smoke(run 47024075994, API 35 시작·FATAL 없음·접근성 안내 화면 확인)
- **1.2.5 릴리스(2026-12-03)**: PR #57 병합(main 3436bfc) · Windows run 47025427938(회사 PC `FELIXLEE`, 서명·검증 통과, 03:14 UTC) · Android run 47025431229(track none, release-apk 03:16:53 UTC) · R2 `--from-public --published-at 2026-12-03T03:16:53Z`, `latest.json` 1.2.5·고정 주소 5개 실제 다운로드 SHA-256 일치 · 사이트 /ko/changelog 1.2.5 확인 · `/v1/stats`의 `windowsVersion`은 API의 latest.json 캐시(5분 TTL)가 갱신되면 1.2.5(1.2.4 사용자에게 업데이트 알림)
- 남은 후보: Play production 트랙 업로드(이번에는 track none), 실기기에서 뒤로 버튼·공유 시트 저장·자동 시작 표시 확인, share.ts 가져오기 오류 문구 번역(낮음), Windows `--autostart` 시 창 깜박임(`visible:false`는 창이 안 뜰 위험이 있어 보류)

## 7-16. 마우스 제스처 트리거 + 랜딩 두 갈래 핵심 기능 → 1.3.0 (2026-12-03)
- **명세**: 사용자 업로드 `autoflow-mouse-gesture-trigger-spec.md`(버튼을 누른 채 그리는 스트로크, 4/8방향, 전역·앱별, 충돌 감지, 움직임 임계값 미만은 클릭, 인식될 때만 컨텍스트 메뉴 억제, 원시 경로 저장 금지, 궤적·진단·설정, 전체 화면·RDP·VM 제외, 관리자 앱은 설명만, 종료 시 훅 해제)를 모두 구현하고 DPI 배율 임계값·편집기 그리기 패드·화살표 버튼·Atlas 템플릿·트리거 실행 Ledger 기록을 추가함
- **엔진(Rust)**: `crates/engine/src/gesture.rs` — 인식기(START_PX 16, SEGMENT_PX 18, MIN_STROKE_PX 36, 최대 8획)와 누름 상태 기계(`Machine`: 안 쓰는 누름은 통과, 움직임 없으면 클릭 재생, 일치하면 실행(앱 바인딩 우선), 불일치는 클릭 재생, 700ms 정지 누름은 down 재생, 그리는 중 Esc 취소, 건너뜀 보고는 30초에 1번), `conflicts()`; 테스트 21개. `capabilities.rs`에 gesture 행 추가
- **Windows**: `crates/engine/src/windows/gestures.rs` — 저수준 마우스 훅 싱크(주입 입력 무시, WindowFromPoint→exe·관리자 권한(10초 캐시)·전체 화면 판정, GetDpiForMonitor 배율), 재생 워커(40ms tick), 클릭 통과 궤적 오버레이(레이어드 창, 450ms 뒤 숨김, 생성은 훅 스레드가 아닌 configure에서). `hooks.rs`는 `want_moves`가 켜졌을 때만 WM_MOUSEMOVE 전달
- **데스크톱**: `platform.rs` Gestures 서비스, `triggers.rs` `sync(..., gestures)`·`apply_gestures()`(충돌로 빠진 플로우는 실패 보고, 꺼지면 전부 해제), `runs.rs` `start_triggered()` + `BridgeEvent::TriggerRun`(단축키·예약·앱/장치 이벤트·제스처로 시작한 실행이 웹 Ledger에 남음), `BridgeEvent::Gesture`(최근 인식 로그)
- **core/web**: 스키마 `Trigger.gesture`, explain·lint(`lint.gestureNoApp`), `gesture.ts`(TS 인식기 = Rust와 동일), 템플릿 `gesture-close-tab`(↓→ = Ctrl+W, 템플릿 20개), 편집기 `GestureEditor.tsx`(그리기 패드·화살표·버튼·수정키·대각선·범위·충돌), 설정 `GestureSettingsCard.tsx`(사용·궤적·전체 화면 건너뛰기·제외 앱(기본: mstsc·VM·원격 도구)·관리자 안내·최근 인식), 12개 언어. 웹·Android에서는 `cap.gesture`("마우스 제스처는 Windows 앱에서 작동합니다")로 표시
- **Android**: FlowParser가 gesture를 수동으로 매핑(앱 멈춤 없음), Capabilities에 gesture=미지원, FixturesTest는 트리거 때문에 Windows 전용인 템플릿도 단계가 허용되면 수동 실행 완료를 기대하도록 수정
- **랜딩**: 홈에 "두 갈래 핵심 기능" 섹션(자동화 플로우 + 마우스 제스처, ↓→ 궤적 애니메이션, reduced-motion 대응), 그 아래 "새 소식 v1.3.0" 띠와 NEW 배너 → `/{lang}/changelog/#v1-3-0`(릴리스마다 `#v1-2-5` 형식 앵커), 기능·Windows 페이지 제스처 카드, 템플릿 수 19→20, 1.3.0 changelog. 12개 언어 × 데스크톱/폰 가로 넘침 없음 확인
- **A–Z 고객 여정 점검**: `apps/web/scripts/smoke.mjs`에 섹션 14(제스처) 추가 — 패드 그리기(짧은 누름=클릭), 화살표, 대각선, 버튼+Ctrl, 앱 범위 필수, 두 플로우 충돌, 설정 스위치·제외 앱 유지, 편집기 → 설정 링크, Atlas 템플릿, 폰 레이아웃, 한국어 원시 키 없음. 이 점검에서 찾아 고친 것: 그리기 패드 안내 아이콘이 패드 전체로 늘어남, 웹 안내가 "Windows 또는 Android 앱 필요"로 잘못 표시, Rust 트리거 표에 gesture 누락, 한국어 "흐름"→"플로우"
- **릴리스**: PR #59 병합(main a489400) · Windows run 47091062694(서명·검증 통과, GitHub Release 11:11 UTC) · Android 릴리스 빌드가 Maven Central 429로 2번 실패 → PR #60(Google Maven Central 미러 + Gradle init 스크립트 + setup-java gradle 캐시, main cd0d1c6) 후 run 47095011532 성공(release-apk 11:25:06 UTC) · R2 `--from-public --published-at 2026-12-03T11:25:06Z` → `latest.json` 1.3.0, 고정 주소 5개 실제 다운로드 SHA-256 일치 · 사이트 /ko/(두 갈래·새 소식)·/ko/changelog(#v1-3-0)·/en/atlas(제스처 템플릿) 확인 · `/v1/stats`의 `windowsVersion`은 API 캐시(5분)가 갱신되면 1.3.0
- 검증: core 166, web 152, api 125, engine(제스처 21 포함)·desktop 테스트, clippy(Linux·`x86_64-pc-windows-msvc`), fmt, `pnpm -r lint`, i18n, 사이트 verify-seo 722페이지, 브라우저 smoke 전체 통과, CI(Windows self-hosted 포함)·Android 에뮬레이터 smoke(시작 정상) 통과
- 남은 후보: 실제 Windows PC에서 제스처 체감 확인(브라우저·탐색기에서 ↓→, 우클릭 메뉴 정상, 게임 전체 화면 건너뜀, 관리자 앱 안내), Play production 업로드(이번에도 track none), 제스처 획 길이·임계값 사용자 조절 옵션, Android 제스처(엣지 스와이프 등) 검토

## 7-17. 전역 전수 재감사 + 보완 → 1.3.1 (2026-12-10)
- **감사 방식**: 웹(27건)·Windows(22건)·Android(15건)·사이트/API(22건)를 영역별로 나눠 실제 코드 근거로 찾고, 오탐을 빼고 모두 고침. Windows 수정은 `cargo clippy --target x86_64-pc-windows-msvc`까지 통과(링크·실행은 CI/실기기에서만 가능), Android 앱 모듈은 컨테이너에 SDK가 없어 CI(android.yml)에서 컴파일 확인
- **새 기능**: 제스처 민감도(낮음·보통·높음, `GestureSettings.sensitivity`, 임계값 ×1.4/1.0/0.7, Rust·TS 동일, 편집기 그리기 패드도 같은 값), 가져오기 오류 번역(`import.err.*`, 2MB 제한), Keyforge 프로필이 재시작 후 자동 재적용(`lib/keyforgeApply.ts`, 이 기기에서 한 번이라도 적용했을 때만 — kv `keyforgeApplied`, 편집·삭제·끄기도 즉시 반영, "플로우 실행" 매핑의 플로우를 `library`로 함께 전달)
- **Android**: 시작 시 트리거 복원을 전용 스레드로(`TriggerEngine.initAsync`, 메인 스레드 멈춤 제거), BootReceiver `goAsync`, 실행 이벤트 50ms 묶음 전달(빠른 반복에서 화면 버벅임 제거), 코루틴·콜백 예외 가드, Scheduler `replace` 전달, `triggerRun` 이벤트(트리거 실행이 Ledger에 남음, `TriggerSource`에 notification 추가), 단축키 start/pause 동작, 정확한 알람·알림 접근 변경 시 트리거 재등록, 알림 권한 2회 거부 시 설정 열기, 확인 알림 스와이프=아니요, 오버레이 표시 실패 시 대기 없이 응답, 공개 안내 대화상자 상태 정리, RunService startForeground 재시도, Back 300ms 폴백, `<queries>`에 com.google.android.gms(OCR이 Play 서비스를 못 찾던 버그)
- **Windows**: 앱 전용 단축키는 그 앱이 앞에 있을 때만 등록(다른 앱에서 키를 먹던 문제, 1초 감시로 증분 등록), 앱 없는 앱 전용 단축키는 오류 보고, Keyforge 해제 시 마우스 설정 복원·비상 정지 키 동기화, 인식 안 된 제스처는 누른 위치에서 클릭 재생, 설정 변경·리셋 중 누름이 사라지지 않음, 그리는 중에도 Ctrl+Alt+Esc는 Halt로, 녹화 중 페이지 이탈 시 녹화 정지, 포인트 선택이 아래 창에 클릭을 흘리지 않음(SetCapture), 절대 좌표 픽셀 정확(4K·다중 모니터), 겹침 방지 경합 제거, 감시 스레드가 잠금을 오래 잡지 않음, 트레이 아이콘 클릭으로 창 표시, 화면 변경 질문에 배율 표시
- **웹**: 좁은 화면 레이아웃(세그먼트·실행 바·배지·캔버스), 편집기 닫기 직전 저장(pagehide), 빈 이름 복원, 직접 연 편집기의 뒤로가기, 삭제 시 이 플로우를 실행하는 플로우 목록, Atlas 중복 생성 방지·커뮤니티 검색 디바운스, 결제 복귀 페이지 네트워크 오류 시 재시도, Halt 키는 수정키 또는 F1–F24만, 실행 취소 토스트가 밀려나지 않음, 화면 변경 확인이 엔진과 같은 규칙(해상도+배율, 좌표 단계가 있을 때만), Keyforge 잘못된 프로필에서 나갈 때 확인
- **사이트/API**: 다운로드 링크 같은 탭, Android 접속 시 Android 버튼·Play 띠 먼저, 첫 화면 문구·새 소식 띠(1.3.1), 제스처 3단계 섹션, Windows 설치 3단계의 잘못된 "Ctrl+Alt+S" 수정, 제스처 FAQ 2개, 개인정보처리방침에 마우스 후크 고지(12개 언어), JSON-LD `softwareVersion`·날짜를 changelog에서 자동, 비밀번호 재설정 메일 비동기(계정 존재 여부가 응답 시간으로 드러나지 않음), `/v1/stats` 다운로드에 `?v=`, billing `/config` 중복 제한 제거, stats 제한 완화
- **릴리스(진행 중)**: PR #63 병합(main aef8557) · 사이트 라이브 1.3.1 확인 · Android run 48468825778 성공(release-apk 2026-12-10T04:05:11Z, 에뮬레이터 smoke 시작 정상, track none, GitHub Release v1.3.1에 APK/AAB) · **Windows 서명 실패**: Azure가 `AZURE_CLIENT_SECRET`을 거부(AADSTS7000215 Invalid client secret, run 48468813119·진단 run 48470232038) → 사용자가 `scripts/windows/setup-azure-signing.ps1`(기본 저장소를 projectteamforyou/autoflow로 수정)을 다시 실행해 비밀번호 갱신 후 windows(version 1.3.1, runner_label OFFICE) 재실행 → R2 `publish-r2.mjs v1.3.1 --from-public --published-at <Windows 릴리스 시각>`
- **CI 메모**: 집 PC 러너(부산집업무용-2)가 메모리 부족으로 rustc가 죽음(2회) → `rust.yml` 수동 실행에 `runner_label` 입력 추가, OFFICE로 통과. `sign.ps1`은 서명 실패 시 signtool 출력 전체를 stderr로 다시 보여 줌(Tauri가 stderr만 전달하므로 원인이 로그에 안 보였음)

## 7-18. 시간 입력 초/ms 전환 + 다중 모니터 실검증 → 1.3.2 (2026-12-14)
- **요청**: "ms라 헷갈림 — ms 유지 + 초 단위로도 쉽게 입력, 단순 매크로 다중 모니터 문제 없는지 실제 테스트"
- **시간 입력**: `components/DurationInput.tsx`(+`OptionalDurationInput`), `lib/duration.ts`(파싱·표시, 테스트 7개). 값은 그대로 ms 저장, 칸 옆 `ms | 초` 전환(기기에 기억, 모든 시간 칸 공통, localStorage `af.durationUnit`), 아래에 다른 단위 힌트(= 1.5초 / = 2500 ms). 어느 모드든 "1.5s", "2초", "250ms", "1m 30s", "1분 30초", "1분 30", "1,5"(쉼표 소수) 입력 가능, 위/아래 화살표 증감. 적용: 단계 편집기(대기·랜덤 대기·누름·드래그·타이핑 간격·폴링·제한 시간·단계 제한 시간·재시도 지연·최대 지연·반복 쿨다운), Easy 간격·누름, 다중 모니터 픽셀 대기, 사람처럼 지연, Keyforge 반복. Easy 요약 "1.5초마다"
- **다중 모니터(에이전트 검토)**: 좌표 경로(VIRTUALDESK 절대 좌표, PMv2 DPI, 녹화=모니터 id+정규화 4자리)는 원래 정확함을 증명. 고친 버그 3개 — ① 사람처럼(humanize) 흔들림이 모니터 가장자리 클릭을 옆 모니터로 넘김 → 세 엔진 모두 원래 모니터 안으로 제한(`keep_on_display`/`keepOnDisplay`) ② Easy 모드에서 보조 모니터 점이 주 모니터 기준(x=-1.33)으로 저장 → `EasyPoint.display` ③ `windows_smoke.rs` 마지막 픽셀 기대값 오류. 화면 좌표 영역 x/y 음수 허용. 테스트: Rust `tests/multimonitor.rs` 8개(5가지 배치·모든 가장자리 픽셀), TS `test/multimonitor.test.ts` 10개(녹화→재생 전 과정), Kotlin 2개
- **실기기에서만 확인 가능**: 150% 보조 모니터에서 후크 좌표, 도킹/해제 시 `\\.\DISPLAYn` id 유지, 실제 절대 좌표 변환. 수동 점검 10분: 150% 모니터를 왼쪽/위에 두고 네 모서리+경계 넘는 드래그 녹화·재생 → 배치 바꿔 재생 → 분리 후 "확인" 질문 확인
- **기타**: `/new/easy` 같은 알 수 없는 링크가 "new.name.easy" 이름 플로우를 만들던 버그 수정(smoke가 찾음). smoke 섹션 15(시간 입력) 추가
- **릴리스(완료)**: PR #64(서명 진단·갱신 스크립트 저장소 수정)·#65(1.3.2, main 6fc0085) 병합 · 사이트 1.3.2 라이브 · Android run 49247987851 성공(release-apk 2026-12-14T08:53:53Z, 에뮬레이터 smoke 시작 정상, track none) · Windows: 사용자가 GitHub Secrets `AZURE_CLIENT_ID`·`AZURE_TENANT_ID`·`AZURE_CLIENT_SECRET`(앱 `sp-autoflow-signing-ci`)을 다시 넣은 뒤 run 49259533603 성공(FELIXLEE, 모든 파일 PROJECTTEAMFORYOU 서명·타임스탬프, 2026-12-14T10:01:16Z) · R2 `publish-r2.mjs v1.3.2 --from-public --published-at 2026-12-14T10:01:16Z` → `latest.json` 1.3.2, 고정 주소 5개 실제 다운로드 SHA-256 일치
- **보안 후속**: `AZURE_CLIENT_SECRET` 값이 채팅에 노출됨 → Azure에서 새 비밀 발급 후 GitHub 값 교체, 노출된 비밀 삭제 권장(이 값은 Windows 서명에만 쓰임: `windows.yml`, `scripts/windows/sign.ps1`)
- **CI 메모**: 집 PC 러너(부산집업무용-2) 메모리 부족 → Windows 릴리스는 `runner_label: OFFICE`, `rust.yml` 수동 실행도 `runner_label` 입력 지원

## 7-19. 이탈 원인 조사 + Android 좀비 WebView + 익명 퍼널 → 1.3.3 (2026-12-17)
- **조사**: API 3일 4xx/5xx는 봇 탐색뿐(정상). 실시간 접속은 Windows 70여 명, Android·웹앱·사이트 0 → 퍼널 데이터가 없어 이탈 지점을 알 수 없었음. 1.3.2 에뮬레이터 logcat에서 **화면 재생성 시 이전 WebView가 앱 전체를 계속 돌리는 좀비**(요청·플러그인 호출 2배, `Handler on a dead thread`, `triggerEvent` 오류) 발견
- **Android**: `MainActivity.onDestroy`가 자기 WebView를 멈추고 destroy(`releaseWebView`), 렌더러가 죽은 경우는 destroy만, `onDetachedFromWindow` 이중 destroy 방어, Back 폴백은 파괴된 액티비티에서 무시. 재생성 원인: 글꼴 크기·굵은 글씨·테마/오버레이(idmap)·SIM 변경(다크 모드·회전은 configChanges로 재생성 안 됨)
- **실사용 여정 테스트**: `scripts/android/journey.mjs`(+`journey-lib.mjs`, 테스트 10개) — 설치→첫 화면 시간→소개 3장→Easy→편집기 저장→라이브러리→설정→`font_scale`로 재생성 2번→WebView 1개·앱 응답 확인, JS 오류·logcat FATAL/ANR/dead thread면 실패, 스크린샷·report.json. `android.yml` `smoke`(수동, 기본 off)가 이것을 실행
- **익명 퍼널**: 마이그레이션 `007_stats_funnel.sql`(stats_presence.first_seen), `POST /v1/stats/event`(허용 목록 이벤트만), 방문 플랫폼별(`visits_<surface>`), 머문 시간 구간(`sess_<surface>_s10|m1|m5|m30|long`, leave 시·매시간 정리 시), `GET /v1/admin/stats?days=`(관리자만). 앱 `lib/stats.ts track()`: first_open(기존 사용자는 제외)·intro_done/skip·flow_created/first_flow·run_ok/failed(하루 30회 한도)·first_run·return_d1/d7. 관리자 페이지 맨 위 "이용 현황(익명)" 카드(플랫폼별 퍼널 %, 머문 시간 막대, 일별 방문·다운로드). 개인정보처리방침 12개 언어에 익명 사용 횟수 고지(최종 수정 12월 17일)
- **다음**: 1~2주 데이터가 쌓이면 관리자 페이지에서 Android 퍼널(소개 완료→첫 플로우→첫 실행)과 10초 미만 비율을 보고 가장 많이 빠지는 단계부터 개선

## 7-20. 1.3.3 이후 전역 전수 재감사 → 1.3.4 (2026-12-17)
- **방법**: 자동 검증 전체(core 176·web 165·api 128·Rust·desktop·Kotlin·journey-lib·브라우저 smoke·사이트 722) 통과 + 라이브 API(배포 후 4xx/5xx 0건, 이벤트 204만) + 리뷰어 2명이 v1.3.0..HEAD 코드 경로를 끝까지 추적. 치명적(크래시·데이터 손실·개인정보) 결함 없음, 확인된 결함 15건 모두 수정
- **Android**: 흐름을 멈춘 키의 뗌이 필터 해제로 다음 앱에 "눌린 채" 남던 문제(consumedDown이 남아 있으면 필터 유지, 해제 시 비움), Back 300ms 폴백과 늦은 `__afBack`이 둘 다 동작하던 문제(800ms + 페이지 측 마감 시각), 트리거 동시 시작 시 겹침 방지 우회(`startFromTrigger` @Synchronized), 첫 실행 접근성 안내가 화면 재생성으로 영구히 사라지던 문제(실제로 보였을 때만 표시 완료 기록, 재생성 후에도 재시도)
- **Windows**: 앱 전용 단축키 등록이 시간 초과되면 다른 앱에서도 키를 잡고 있던 문제(시간 초과도 live로 보고 다음 틱에 해제)
- **웹**: Keyforge "플로우 실행"이 편집·삭제 전의 플로우를 실행(매핑된 플로우 id+revision이 바뀌면 다시 적용), 시간 칸 "1,500"(ms)이 2ms로 저장(천 단위 구분 인식), Halt 키 Shift+글자 허용 금지, 빈 Pro→Easy 전환 시 정지·시작 단축키 유지, 위험·화면 변경 확인창의 기본 포커스를 취소로, 관리자 90일 차트 가로 넘침
- **익명 퍼널 정확도**: 기존 사용자의 재방문을 신규 코호트에서 제외(재방문률 수백 % 방지), 첫 플로우를 모든 생성 경로(템플릿·가져오기·녹화·복제)에서 세고 소개가 자동으로 여는 시작 플로우는 제외, 재방문 날짜를 현지 달력 기준으로, 백그라운드에서 leave가 유실된 뒤 돌아온 탭은 세션 두 개로 분리(API `touchPresence`)
- **미확인(실기기)**: Windows 트레이로 숨긴 창이 WebView2에서 hidden으로 보고되는지(아니면 '지금 접속'·30분+ 세션에 계속 잡힘) — 트레이로 숨기고 3분 뒤 관리자 '이용 현황'의 Windows 접속 수 확인

## 7-21. 지속 버그 탐색·업그레이드 3회 → 1.3.5 (2026-12-18)
- **방식**: 매 회차 영역별 에이전트(웹 실브라우저·core+API·Android·Windows·사이트/스토어)가 찾고 검증하고 고침 → 다음 회차 첫 에이전트가 직전 커밋을 독립 재검토(1·2회차 커밋 모두 "회귀 없음") → 회차마다 전체 검증. 커밋: 1회차 b5abcdb(32건), 2회차 0afa90a, 3회차(본 PR)
- **데이터 안전**: 닫기 직전 편집이 IndexedDB 쓰기 유실로 사라지던 문제 → `lib/pendingEdit.ts`(localStorage에 동기 보관, `store.init`이 준비 전에 반영, 더 새 저장·삭제된 항목은 무시) — 플로우·Keyforge 프로필 둘 다
- **엔진 3종(TS·Rust·Kotlin, 공용 fixture)**: 폴링 대기(waitFor/waitForPixel) 마감 초과 없음, 로컬망 판정에 `.local/.lan/.home.arpa/.internal`·단일 레이블 호스트(IDN 포함), 숫자 리터럴 오버플로 오류, 일시정지 시 눌린 키 해제·재개 시 다시 누름(Windows 백엔드), cron `@daily` 등 단축형(Rust·웹 추가), 서머타임 종료 시 고정 시각 1회(Rust·Kotlin)
- **녹화**: 수정키 단축키 앞 대기 보존, 긴 스크롤 분할, 놓침 이벤트를 드래그 대신 클릭
- **Windows**: 종료 교착(`InternalGetWindowText`), 녹화 정지·창 목록·셸 열기를 UI 스레드 밖으로, 4K OCR 축소, UIA 서버측 조건, 제스처 오른쪽 버튼·트레일 훅, 클립보드 누수, cron 오버플로·시계 되돌림
- **Android**: HTTP 리디렉션 미추적(데스크톱과 동일), 접근성 꺼짐 시 대기 중 제스처 실패 처리, 키보드·시스템 UI를 앱 전환으로 안 봄, 비밀번호 항상 마스킹, 핫키 반복 소비, OCR 비트맵 회수, 파일 읽기 10MB 제한, 알림 그룹 요약 무시, 한글 내보내기 파일명. 앱 모듈 컴파일 하네스: scratchpad `hardening/android/compile`(실제 Android 36 jar + Capacitor/AndroidX AAR, SDK 없이 타입 검사)
- **웹**: 500개 라이브러리 검색 600→40ms·일괄 태그 104→3초·복원 36→2초(HashLink·일괄 저장), 잘못된 동기화 암호 즉시 감지, cron 오류 표시, 접근성 꺼짐 시 단축키·앱 트리거 경고(Android), 편집기 상단 한 줄, Practice Canvas·편집기 헤더 휴대폰 레이아웃, 언어별 시간 단위, 가져오기·복원 오류 문구(`IMPORT_PROBLEMS`), smoke가 vite를 남기지 않음(preview API), 오프라인 청크 오류 카드
- **사이트·스토어**: 휴대폰 언어 메뉴 잘림, 개인정보처리방침(다운로드 서버·Android 알림/화면캡처/정확한 알람·저장 항목) 12개 언어, 휴대폰용 768px 히어로, Play 등록정보(접근성 용도·알림 트리거·화면 확인·익명 횟수) 12개 언어 — **Play Console 등록정보는 `play-listing`(이미지 off)로 올리고, 데이터 보안 양식은 오너가 `docs/PLAY_RELEASE.md` 2.4대로 직접 갱신**
- **실기기 확인 목록**: Windows — 종료 20회, 녹화 중 멈춘 앱에서 정지, 4K OCR, 일시정지 중 눌린 키, 제스처 오른쪽 버튼, 서머타임; Android — 접근성 끈 채 실행, 키보드 열기 시 앱 트리거, OCR 반복 메모리

## 7-22. 리텐션 강화 3회 왕복 → 1.3.6 (2026-12-21)

- 출발점(운영 데이터): Railway 로그에서 `/v1/stats/leave` 429가 하루 3,079건 → 원인은 우리 HeadlessChrome 스모크 테스트가 운영 API에 집계된 것. `apps/web/src/lib/stats.ts` `isAutomated()`(webdriver·HeadlessChrome·bot UA·dev, Cubot 휴대폰 예외)와 사이트 `apps/site/src/client.js`에서 자동화 브라우저 제외. `db.unavailable`(ECONNRESET) 2건 → `apps/api/src/db/client.ts` `retryOnDrop`(50 ms 후 1회, 멱등 쿼리만: authenticate·leave·touchPresence·snapshot), `keep_alive: 10`, 테스트 `apps/api/test/db-retry.test.ts`(TCP 프록시로 연결 끊기 재현).
- 1차(5영역): 웹 — 쉬운 모드에서 실행 버튼이 비활성일 때 이유 표시, 빈 텍스트 경고, Android 접근성 꺼짐이면 카운트다운 전에 안내(`runner.ts`·`triggers.ts drivesInput`), 실패 토스트에 '자세히'/'접근성 켜기', 단축키 입력칸 포커스 해제 시 수신 중지, 시작 실패 화면 번역+새로고침. 코어 — `easyLimits`(반복 횟수에 맞게 시간·동작·라운드 한도 상향), 녹화 시 서로 다른 버튼 클릭을 더블클릭으로 합치지 않음, 조건식 오류에 고치는 법 힌트(런타임 메시지는 불변). Android — APK 설치 Android 13+의 '제한된 설정' 안내(`a11y/A11ySetup.kt`, `DeviceState.accessibilityMayBeRestricted`), 접근성 켠 직후 앱으로 복귀(Agree 후 10분 이내, 벽시계 시각 저장), 실행 중 Halt 오버레이에 FLAG_KEEP_SCREEN_ON(일시정지 시 해제), 안내문에 실제 서비스 이름. Windows — `crash.rs` 패닉 훅(crash.log + 메인 스레드 패닉 시 메시지 박스, WebView2 실패 포함), 관리자 권한 앱 대상 클릭/키는 UIPI로 막히므로 permission 오류로 설명(`backend.rs check_reachable*`), 관리자 실행 중 두 번째 실행 시 창 표시(`ChangeWindowMessageFilterEx`), `files.rs` 백신 잠금 재시도. 사이트 — Android FAQ 서비스 이름 12개 언어, Android 13+ 제한된 설정 단계 추가.
- 2차: 1차 독립 리뷰(비활성 컨테이너 안 탭 때문에 실행이 막히던 문제, Cubot UA 오탐 수정) + 예전 쉬운 모드 흐름 한도 자동 상향(`upgradeEasyLimits`, 사용자가 바꾼 한도는 유지, revision·updatedAt 불변) + 린트 `lint.typeEmpty`·`lint.imageMissing`(경고, 공유 흐름 이미지 누락 안내, ImportReview 알림) + Ledger 흐름 필터 막다른 길 + Windows 자동 시작 재작성(`autostart.rs`: 따옴표 경로, 현재 exe 가리킬 때만 켜짐, 시작 시 오래된 항목 조용히 복구, HKLM 잔여 항목 처리) + 화면을 누르거나 읽는 실행은 카운트다운 후 AutoFlow 창 최소화·종료 시 복원(`run_window.rs`, UI에서 시작한 실행만).
- 3차: 2차 리뷰에서 `RegGetValueW` 플래그 조합(REG_SZ|REG_EXPAND_SZ, NOEXPAND 없음)이 항상 87 오류 → 자동 시작이 통째로 동작 안 할 뻔한 버그 수정. 재발 방지로 Windows 전용 실제 레지스트리 왕복 테스트 추가, `rust.yml` Windows(self-hosted) 잡에 `cargo test -p autoflow-desktop --lib` 단계 추가(분 과금 없음). 홈 상단 '자리를 비운 사이 실패한 실행 N건' 알림(`lib/awayFailures.ts`, `af.lastSeen`), Ledger `?status=failed` 필터, 홈 최근 실행 표의 긴 이름이 360px에서 화면을 밀어내던 문제, 스튜디오 홍보 카드 줄바꿈.
- 실기기 확인 필요: Windows — 설정에서 자동 시작 켜기/끄기 후 재로그인, 다른 폴더 재설치 후 자동 시작, 관리자 권한 메모장 대상 클릭 시 오류 문구, 관리자 실행 상태에서 시작 메뉴로 다시 실행, 화면 클릭 매크로 실행 중 창 최소화·복원과 Halt. Android — 웹사이트 APK로 설치 후 접근성 켜기(제한된 설정 안내), 접근성 켠 뒤 앱 복귀, 긴 실행 중 화면 유지.

## 7-23. A–Z 전수 실행 검증 → 1.3.7 (2026-12-22)

- 방식: 6개 영역(엔진 3종 차등 비교, 웹 화면, 편집기, API, Windows(Wine 9 + mingw), Android·사이트)에서 실제 실행으로 항목별 확인 → 합친 뒤 변경을 만들지 않은 검토자 2명이 독립 검토 → 재현 테스트를 붙여 수정. 합계 905항목.
- 긴급 수정(PR 72, 웹만): 이메일 인증·비밀번호 재설정·`/s/<id>` 링크가 1.2.0 이전부터 아무 일도 하지 않음. 원인은 HashRouter가 첫 렌더에서 `#token=…`을 `#/`로 바꾸는 것. `apps/web/src/lib/incoming.ts`가 라우터보다 먼저 읽는다. 이 순서를 바꾸면 재발한다(`incoming.test.tsx`).
- 엔진(TS·Rust·Kotlin 동시): Rust 정규식을 `crates/engine/src/safe_regex.rs`(TS 엔진 이식)로 교체, 빈 그룹 중첩 반복이 컴파일을 끝내지 못하던 문제는 세 엔진 모두 수정. 밤샘 시간 규칙은 시작 요일 기준. Android cron은 30분 서머타임(로드하우섬) 무한 반복과 자정이 사라지는 지역의 누락 수정. 이미지 찾기는 f64 합계와 떨어진 후보 8~32곳(`imagematch.rs`, `ImageMatch.kt`).
- 녹화: 2,000단계 초과는 그룹으로 나눔, 실행 제한은 녹화 길이에 맞춤(`recordingRunLimit`), Windows에서 앱이 1초 안에 답하지 않으면 비밀번호 칸으로 보고 가림(`uia.rs password_answer`).
- 웹: 동기화 재시도·중복 충돌·새 버전 항목 보존(`sync.ts`), 탭 간 변경 반영(`tabs.ts`), 저장 실패 알림(`lostWrites.ts`), 요청 제한 시간은 전체가 아니라 무응답 시간 기준(`api.ts`), 위치 트리거 공유 전 확인, 라이브러리 500개 5.0초→1.8초(`growingList.ts`), 관리자 부여·회수는 화면에 보이는 계정에 적용.
- API: 마이그레이션 `008_rating_race_and_presence.sql`(이전 서버 코드와 함께 동작 확인), 클라이언트 IP는 Railway의 `X-Real-IP` 사용(`TRUST_REAL_IP=false`로 끔, API 도메인 앞에 Cloudflare 프록시를 켜면 재검토 필요), 메일 3회 재시도, 신고 1년·관리자 로그 IP 30일 후 삭제. 결제 기록 5년 후 삭제는 아직 코드 없음(기한이 된 기록 없음).
- Windows: 멈춘 창에서도 정지 동작, 종료 시 재매핑 키 해제, 훅 10초 감시 후 재설치, `ShellExecuteExW` + `SEE_MASK_NOASYNC`, 마우스 좌우 바꿈 보정(`input.rs`).
- Android: 실행 하나 정지가 전체 정지로 이어지던 문제, 파일을 자기 자신에게 복사하면 사라지던 문제, 시간대 변경 시 예약 이동(지난 예약은 보존). 앱 모듈에 Robolectric 테스트 추가(CI 캐시 약 315MB).
- 실기기 확인 필요: Windows — 마우스 좌우를 바꾼 상태에서 왼쪽 클릭(오른쪽 클릭이 되면 `input.rs`의 보정을 되돌릴 것), 전체 경로 앱 실행, 일본어·중국어 OCR, 배율이 다른 모니터로 창 이동, 느린 앱에서 비밀번호 녹화. Android — 시작 상태, 빠른 두 번 탭 녹화, 접근성 설정 왕복. API 배포 후 — 서로 다른 두 네트워크의 요청 제한이 분리되는지.
- 남은 후보: 편집기 단계 행 안의 중첩 버튼(axe serious), Canvas 상단 바 360px 높이, 독일어 호칭 du/Sie 통일, zh/ru/id 용어 통일, 녹화 재생 50ms 대기로 넓어진 빠른 탭 누락 구간.
- 오너 할 일: Play 데이터 보안 양식(ML Kit 포함), Play 등록정보 게시, Cloudflare Web Analytics 꺼짐 확인, 바뀐 개인정보처리방침 문구 확인, 채팅에 노출된 `AZURE_CLIENT_SECRET` 교체.

## 7-24. 완성도 개선 → 1.3.8 (2026-12-22)

- 점검 방식: 화면 34종 × 폭 3종(360·768·1280) × 테마 2종 × 6개 언어(1,224개 화면)에서 넘침·잘림·미번역·axe를 자동 확인하고, 고친 뒤 바뀐 화면을 다시 확인.
- 휴대폰 상단 바: `Shell`의 `dense` 화면(편집기·Canvas·Stage)은 640px 이하에서 언어·테마 버튼(`.topbar-prefs`)을 숨김(설정과 다른 화면에 그대로 있음). Canvas의 속도·모니터·디버거는 1880px 이하에서(넓은 화면에서도 상단이 2~3줄로 접히던 문제) `canvas.options` 시트로 이동. 상단 바 높이는 360px 기준 167~207px에서 121px로 감소.
- 낭독기: 편집기 단계 카드는 `.node`(위치·끌기) 안의 `.node-main`이 버튼이고 접기·건너뛰기·삭제는 그 옆에 있음. 화면마다 h1 하나, 카드 제목은 `<h2 className="h3">`(모양은 `.h3`, 순서는 태그).
- 용어: 독일어 du·Flow, 중국어 你, 러시아어 сценарий, 인도네시아어 alur, 프랑스어 flux, 베트남어 luồng으로 통일. 새 문구도 이 기준을 따를 것(제품명 Practice Canvas·Safety Score·Halt·Guardrails는 영어 유지).
- Android 녹화: 빠르게 이어지는 탭은 `TouchBurst`(간격 180ms)로 모아 한 제스처로 전달. 대신 녹화 중 탭 하나가 아래 앱에 전달되는 시점이 180ms 늦어짐.
- 위치 트리거가 있는 플로우를 파일로 내보내면 `share.placeInFile` 안내 표시.
- 결제 기록 5년 뒤 자동 삭제는 만들지 않음(되돌릴 수 없고 첫 대상이 2031년경). 필요 시점 전에 결정할 것.
- 릴리스(2026-12-22 23:08 KST 완료): main 3956bf4(PR 74), Windows 실행 51073942836(서명 4개), Android 실행 51073947918(versionCode 47), R2 `latest.json` 1.3.8과 파일 5개 SHA-256 일치, Play 업로드 51076971394, 프로덕션 제출 51077669417(Google 심사 대기).
- 첫 에뮬레이터 확인은 설정 화면 제목이 h1로 바뀐 것을 `scripts/android/journey.mjs`가 몰라 실패. 스크립트만 고쳐(PR 75) 같은 앱 코드로 다시 돌린 실행 51075354104에서 6단계 통과. 화면 제목 태그를 바꾸면 이 스크립트와 `scripts/play/demo-video.mjs`의 선택자도 확인할 것.
- 실기기 확인 필요와 오너 할 일은 7-23과 같음.

## 7-25. 전역 전수 검사 → 1.3.9 (2026-12-23)

- 방식: 4개 영역(웹 실행, 엔진·Windows(Wine), Android(Robolectric), API·사이트)을 따로 점검하고 재현된 문제만 고친 뒤, 재현 스크립트와 회귀 테스트로 다시 확인.
- 운영 기록: 2026-12-22 18:26~19:29 KST에 Postgres 저장이 최대 193초 멈추고 API가 SIGTERM으로 두 번 재시작, `/v1/stats/*` 502 약 270건. 원인은 플랫폼 쪽으로 보이나 확정하지 못함. 대응: 집계는 DB 연결 6개까지만 쓰고 4초(다운로드 0.3초) 뒤에는 기다리지 않음(`routes/stats.ts`), `statement_timeout` 30초.
- 녹화 변환(`packages/core/src/record.ts`, `hangul.ts`): 마우스 조작 중 누른 Ctrl·Shift 유지, Win·Alt 단독 누름, 1초 이상 멈춤 유지, Backspace 반영, AltGr·악센트, 한글 두벌식 조합. Windows 녹화기는 한국어 입력 상태면 `ime: "hangul"`과 자판 글자를 보내고, 일본어·중국어 입력기는 `ime: "other"`로 키를 그대로 다시 누름.
- Windows 키 이름: `RawEvent::Key.base`(Shift·Ctrl 없는 이름)를 누를 때와 뗄 때 똑같이 사용. `key`는 뗄 때 달라질 수 있어 짝 맞추기에 쓰지 말 것. 녹화기는 자기 프로세스 창에 대한 입력을 뺌(`skip_own`).
- 단축키: 시작과 정지가 같은 키면 `Binding::Toggle`, 앱별 단축키는 앱이 다르면 같은 키 허용. 삭제한 플로우는 `triggers_sync`의 `known`으로 네이티브에서도 지움.
- Android 녹화: 손가락별로 추적하고 뗄 때 기록, CANCEL은 버림, 키보드 위 터치는 전달만 하고 글자는 텍스트 이벤트로 기록, 키보드 오른쪽 아래(검색·전송)는 줄바꿈이 없으면 Enter로 기록. 녹화 중에만 `notificationTimeout` 0과 `FLAG_RETRIEVE_INTERACTIVE_WINDOWS` 사용.
- 두 탭: 편집 중이 아니면 다른 탭·동기화의 변경을 바로 받고, 편집 중이면 내 것을 남기고 다른 쪽은 버전 기록에 보관.
- 결제: `paymentFailure`가 KCP [3017](팝업 차단)·[3001](취소)을 구분. [3001] 문구는 추정이므로 포트원 콘솔에서 실제 문구 확인 필요. PayPal 정산 대기(`capture_pending`)는 30일까지 확인, 계정 삭제 뒤 결제가 완료되면 자동 환불(`account_deleted_refunded`).
- 실기기 확인 필요: Windows 한글 입력 녹화(IME 상태 감지는 Wine에서 확인 불가), Android 실제 키보드 녹화와 검색 키, Android 14 이상 화면 공유 동의창, 7-23의 항목.
- 남은 후보: Keyforge "장치" 규칙은 Windows에서 동작하지 않음, 포트원 콘솔에서 직접 환불하면 이용권은 관리자 화면에서 따로 회수해야 함, zod 3의 권고(요청 크기 제한으로 완화)는 zod 4 이전 때 해소.
- 릴리스(2026-12-23 13:01 KST 완료): main 3e6a16f(PR 76), Windows 실행 51241031734(서명 4개), Android 실행 51241034545(versionCode 49, 에뮬레이터 6단계 통과), R2 `latest.json` 1.3.9와 파일 5개 SHA-256 일치, Play 업로드 51242024134, 프로덕션 제출 51242399997(Google 심사 대기).

## 7-26. 세계 동종 프로그램과 비교 → 1.4.0 (2026-12-23)
- 비교 대상: Macro Recorder(macrorecorder.com), Jitbit, Pulover's Macro Creator, Power Automate Desktop, Ui.Vision, Keyboard Maestro, MacroDroid. 부족했던 점 중 효과가 큰 두 가지(표 데이터 반복, 모양으로 찾는 클릭)를 넣고, 독립 검사 두 번에서 나온 오류를 고쳤다.
- 표 반복: `apps/web/src/lib/table.ts`, `components/TableDialog.tsx`. 행은 셀을 탭으로 이은 목록 변수로 저장하고 `forEach` 안의 `setVar`가 `split(row, "\t")[n]`으로 셀에 이름을 붙인다. 엔진은 바뀌지 않아 이전 버전 앱에서도 실행된다. 한도: 10,000행·40열·800KB. 실행 제한(시간·동작 수)은 표 크기에 맞춰 올린다. 공유·내보내기·Atlas 게시 전에 표 내용을 넣을지 묻는다.
- 모양으로 찾는 클릭(Windows, 녹화 화면의 스위치, 기본 꺼짐): 클릭 단계의 `look`(72×40 흑백 PNG base64). `crates/engine/src/look.rs`가 제자리 → 주변 → 모니터 전체 순으로 찾고, 칸별 비교(`same_thing`)로 글자가 다른 버튼을 걸러낸다. 최대 2초 뒤에도 없으면 `onMiss`(녹화 위치 클릭 또는 실패). Wine에서 옮겨진 창으로 확인했고 실제 Windows PC에서는 아직 확인하지 않았다. 공유 시 `sanitizeForSharing`이 그림을 뺀다(백업 파일에는 들어 있음).
- 고친 오류: 실행 두 번 누르면 같은 매크로 두 개 실행(앱·Rust·Android 모두 막음), 예약 실행이 끝나면 긴 실행의 정지 버튼이 사라짐, 일시정지 시간이 제한 시간에 포함됨(세 엔진 `activeNow`), "플로우 실행"으로 부른 플로우가 자기 스테이지·장면을 잃음(공통 시험 `called-flow-own-stage-and-scenes`), Windows 간격 예약이 앱을 켤 때마다 처음부터 셈(`intervals.json`), 시계 변경일 예약 누락·중복, 백업 복원이 Keyforge 프로필을 덮어씀, 복사본 예약 중복 실행(`copyOf`), 버전 복원 때 폴더·별표 사라짐, 동작하지 않던 Keyforge 기기 규칙.
- 일부러 남긴 것: 플로우 실행으로 부른 플로우의 지원 안 되는 단계·녹화 화면 크기 차이는 실행 전에 묻지 않는다(이미 쓰는 예약 실행이 멈출 수 있음). 쉬운 모드의 "N분 동안"은 일시정지 중에도 시계대로 끝난다. cron 시각에 PC가 꺼져 있으면 건너뛴다.
- 릴리스(2026-12-23 17:53 KST 완료): main 7089379(PR 77), Windows 실행 51289099354, Android 실행 51289103277(versionCode 50, 에뮬레이터 6단계 통과, 첫 화면 4.5초), R2 `latest.json` 1.4.0과 파일 5개 SHA-256 일치, Play 업로드 51291053728, 프로덕션 제출 51291318613(Google 심사 대기).

## 7-27. 야간 자동 개선 → 1.5.0 (2026-12-23)
- 방식: 네이티브(Windows·Android)와 웹 화면을 따로 실제로 조작해 오류를 찾고, 재현된 것만 고친 뒤 같은 스크립트로 다시 확인했다. 공개 전 독립 검토를 두 영역에서 한 번 더 했다.
- 엑셀 파일 바로 열기: `apps/web/src/lib/xlsx.ts`(외부 라이브러리 없이 첫 번째 보이는 시트와 날짜를 읽음. 전화번호 `000-0000-0000`, 앞자리 0, 백분율, 24시간 넘는 시간은 보이는 그대로 가져오고, 금액은 숫자만). 실행할 때마다 CSV 다시 읽기: 식 함수 `csv(text[, skip[, separator]])`를 세 엔진(`packages/core/src/csv.ts`, `crates/engine/src/csv.rs`, `Csv.kt`)에 똑같이 넣고, 화면의 스위치는 Windows에서만 보인다. 결과는 붙여넣은 표와 같은 형식(행마다 셀을 탭으로 이은 글자)이라 셀 이름 붙이기가 같고, 최대 200만 칸까지만 받는다(한 줄만 매우 긴 파일이 메모리를 다 쓰던 문제). 파일 읽기로 바꾸면 붙여넣었던 행은 플로우에서 빠진다. 1.4.0 이하 앱은 `csv()`를 모른다.
- 실행 막대의 변수 보기: `lib/runner.ts` `liveVars`, `components/Shell.tsx` PulseBar. 화면에만 보이고 저장하거나 보내지 않는다.
- 녹화 단계 이름(Windows): 클릭한 버튼 이름을 UI Automation `ElementFromPoint`로 읽어 단계 제목으로 쓴다. 비밀번호 입력 중, 숫자판·화면 키보드의 글자 하나짜리 버튼, 탭(브라우저 페이지 제목)은 남기지 않는다. Wine에는 이 기능이 없어 실제 Windows PC에서 확인이 필요하다.
- 요소를 찾는 클릭은 최대 3초 기다린다(Windows `backend.rs` resolve, Android `AndroidBackend.kt`). 단축키로 시작한 플로우는 그 단축키의 Ctrl·Alt·Shift·Win을 뗄 때까지 최대 5초 기다린 뒤 입력한다(`input.rs` `wait_for_hotkey_release`, `runs.rs` `start_keys`). 프로그램이 대신 떼지 않는다: 떼면 Windows가 긴급 정지(Ctrl+Alt+Esc)를 알아보지 못한다.
- Android: WorkManager를 앱 시작이 아니라 처음 쓸 때 준비한다(`AutoFlowApp`의 `Configuration.Provider`, 매니페스트에서 초기화 제거). 글자는 커서 위치에 넣고, 이어폰 연결은 한 번만 알린다. 알림 트리거는 진행률처럼 계속 갱신되는 알림이면 글이 바뀔 때만, 그 밖의 알림은 같은 글이라도 새로 올라오면 실행한다.
- Keyforge: 고치다 만 항목이 있어도 나머지는 저장한다. 고치다 만 항목은 마지막으로 저장된 값으로, 규칙은 통째로 이전 값으로 되돌린다(`withoutInvalid`). 규칙 하나만 빠지면 프로필이 하루 종일 켜지기 때문이다.
- 쉬운 편집기의 점 판은 눌렀다 뗄 때만 점을 추가한다(휴대폰에서 화면을 넘기다 점이 늘던 문제).
- 편집기 속도: `ProEditor.tsx`의 단계 목록은 `sameNode`로 바뀐 단계만 다시 그린다. 단계에 새로 보여 줄 값을 추가하면 `NodeProps`와 `sameNode`에도 넣어야 화면이 갱신된다. 단계를 직접 고치지 말고 항상 새 객체로 바꿀 것.
- 정지·긴급 정지: 네이티브가 거절하면 이유를 알리고, 모르는 실행이라고 답하거나 8초 안에 종료 소식이 없으면 앱이 기록을 끝낸다(`lib/runner.ts` `endLost`).
- 최신 Chrome(158에서 확인)은 `scrollIntoView` 같은 스크롤 함수가 Promise를 돌려준다. `useEffect(() => el.scrollIntoView(...))`처럼 쓰면 React가 정리 함수로 착각해 화면 전체가 멈춘다(1.3.7~1.4.0의 명령 팔레트가 그랬음). 이런 effect에는 `void`를 붙일 것. `apps/web/test/setup.ts`가 모든 테스트에서 최신 Chrome처럼 Promise를 돌려준다. 화면 시험은 항상 `/opt/pw-browsers/chromium`(최신)으로 할 것.
- 일부러 남긴 것: Windows 스토어 앱은 모두 `ApplicationFrameHost.exe`로 보여 앱별 규칙이 구분하지 못한다(실제 PC에서 확인하며 고쳐야 함).
- 릴리스(2026-12-23 20:22 KST 완료): main 7dab5c8(PR 78), Windows 실행 51318263485(서명 5개), Android 실행 51318267410(versionCode 51, 에뮬레이터 6단계 통과, 첫 화면 2.8초), R2 `latest.json` 1.5.0과 파일 5개 SHA-256 일치. Play에는 올리지 않음(같은 날 밤 1.5.1만 제출).

## 7-28. 첫 이용 과정 점검 → 1.5.1 (2026-12-23)
- 방식: 최신 Chromium(158)에서 휴대폰·Windows·Android 셸로 첫 10분 사용 과정을 실제로 조작해 찾은 12건과 Android 장시간 실행 점검 결과를 고침.
- **Windows 글자 키**: 편집기에서 눌러 만든 키는 대문자로 저장되는데(`keyFromEvent`), `keymap.rs`가 대문자를 Shift로 해석해 2026-11-24(1.2.x)부터 Ctrl+C가 Ctrl+Shift+C로, W가 Shift+W로 눌렸다. 이제 글자의 대소문자는 의미가 없고 Shift는 `modifiers`에 있을 때만 누른다(Android `KeyActions.kt`도 같음). 저장된 플로우는 그대로 정상 동작한다.
- **키 저장 규칙**(`components/ui.tsx` `keyFromEvent`): 라틴 글자는 자판에 인쇄된 글자(`e.key`), 다른 문자·입력기 조합 중이면 자리(`e.code`), 숫자패드는 `Numpad0`·`NumpadAdd` 이름, AltGr는 만들어진 글자, `Dead`·`Process` 등은 저장하지 않는다. 예전에 저장된 "1"은 숫자패드와 윗줄 숫자 모두에 맞는다(Keyforge). 숫자패드 단축키는 예전 값으로는 구분할 수 없어 다시 지정해야 한다. 한/영은 `HangulMode`=`KanaMode`, 한자는 `HanjaMode`=`KanjiMode`로 같게 본다(`keys.rs`).
- 화면에서 만든 값과 엔진 동작이 어긋나는 오류를 찾을 때는 Wine 드라이버(실제 `SendInput`과 대상 창)로 저장 형식 그대로 넣어 볼 것. 단위 테스트만으로는 Ctrl+C 오류를 한 달 동안 놓쳤다.
- 100% 위치는 마지막 픽셀(`placePoint`, 세 엔진 같음). "앱 실행" 인자와 창 제목에도 `{{변수}}`를 넣을 수 있다. 앱 이름에는 일부러 넣지 않았다(승인 때 어떤 앱인지 보여야 함). 인자에 변수가 있으면 `risk.launchVars`, 저장된 비밀 값이 있으면 `risk.secretExposed`로 실행 전에 승인을 받는다(세 엔진 같음). "프로필 전환"의 `default`는 자동.
- 이벤트 폭주: 대기 없는 반복은 초당 수십만 개의 이벤트를 만든다. Android `EventQueue.kt`, Windows `outbox.rs`가 50ms마다 묶음으로 보내고, 1,000개가 넘게 밀리면 오래된 단계 이벤트를 버린다(상태·종료·변수의 마지막 값은 유지, 버린 수는 `dropped`). 새 이벤트 종류를 넣을 때 버려도 되는지 두 곳에서 정할 것.
- Android 실행: 제스처는 `Mutex`로 하나씩 보내고 끊긴 짧은 탭은 다시 한다. 입력 단계는 글 상자를 3초까지 기다린다. 접근성 서비스가 켜져 있는데 아직 연결되지 않았으면 5초까지 기다린다. 실행 중에는 부분 절전 잠금(WAKE_LOCK)을 최대 30분만 잡는다(Google Play의 과도한 절전 방해 집계를 피함). 제스처와 입력은 차례가 온 순간에 일시정지·보호 화면을 다시 확인한다. 잠금 화면·설정 화면은 탭·입력을 하는 실행만 멈춘다(`failAll`). 시계를 바꾸면(TIME_SET) 예약을 다시 잡는다.
- 뒤로 가기: `apps/web/src/lib/back.ts`. 대화상자가 아닌 시트·메뉴는 `useBackCloses(open, close)`로 등록해야 Android 뒤로 가기로 닫힌다. 화면을 닫을 때는 부모 주소로 `navigate`하지 말고 `goBack(navigate, 부모)`를 쓸 것(부모를 새로 쌓으면 뒤로 가기가 같은 화면을 맴돈다).
- 화면이 새로 만들어져도 실행이 이어 보임: 브리지 명령 `runs_active`(Windows `runs.rs` `active`, Android `RunManager.activeRuns`), 웹 `lib/runner.ts` `adopt`. 녹화 중이었다면 `lib/recording.ts` `rescueRecording`이 끝내고 저장한다.
- 슬라이더는 `components/ui.tsx`의 `Range`를 쓸 것(손가락으로 넘기다 바뀐 값을 되돌림). 이름 자르기는 `lib/clip.ts`(이모지 반쪽 방지).
- 표 공유 질문은 `chooseDialog`로 세 가지 답(넣기, 빼기, 취소)을 받는다.
- 릴리스(2026-12-23 21:46 KST 완료): main 58064fb(PR 79), Windows 실행 51333718881(서명 5개), Android 실행 51333723333(versionCode 52, 에뮬레이터 6단계 통과, 첫 화면 4.0초), R2 `latest.json` 1.5.1과 파일 5개 SHA-256 일치, Play 업로드 51335308197, 프로덕션 제출 51335547565(Google 심사 대기, 1.4.0(50)을 대체).

## 7-29. 계정·동기화·결제와 녹화 대조 → 1.5.2 (2026-12-23)
- 방식: 실제 API와 PostgreSQL 16을 로컬에서 띄우고 최신 Chromium(158)으로 계정·동기화·결제·관리자를 조작(결제사와 메일은 대역), Wine에서 실제 녹화기로 약 70가지 입력을 녹화해 재생과 창이 받은 메시지를 대조.
- **계정 경계**(`apps/web/src/lib/account.ts`): 동기화 키, 위치(`cursor`), 리비전은 계정 하나의 것. 로그인·로그아웃·세션 만료는 모두 `enterAccount`/`leaveAccount`를 지난다(`lib/api.ts`가 부름). 화면에서 따로 지우지 말 것. 나간 계정의 상태는 `sync:state:<계정 id>`에 남겨 같은 계정이 돌아오면 이어서 쓴다(지우면 충돌 사본이 생기고 삭제한 플로우가 돌아옴). 서버가 토큰을 거절하면(`401 unauthorized`) 어느 요청이든 세션을 끝내고 `af:account` 이벤트로 화면에 알린다.
- **암호 구문**: 업로드 전에 `proveKey`가 키를 확인한다. "새로 시작"(`sealAnew`)은 서버에 키 확인용 항목(`settings/synckey`)을 먼저 올리고 이 기기의 항목을 새 키로 다시 올린다. **아무것도 지우지 않는다**(삭제 표시를 보내면 다른 기기의 플로우가 지워짐). 예전 키로 잠긴 항목은 서버에 남고, 확인용 항목이 이 키로 열리면 건너뛴다. 확인용 항목의 리비전이 지난번(`settings.sync.keyRev`)과 다르면 누군가 새로 시작한 것이므로, 그 기기는 전체를 다시 살펴보고 예전 키로 잠긴 것 중 가진 것을 올린다. 새로 시작한 기기가 더 오래된 내용을 가졌을 수 있어 서로 다른 항목은 두 버전을 모두 남긴다("(충돌)" 사본). 다시 올릴 때 `contentHash`를 일부러 다르게 하는 이유: 1.5.1 이하가 해시만 같으면 열어 보지 않고 예전 키로 계속 올리기 때문. 키는 탭 하나의 메모리에만 있으므로 소유자(계정, 지문)를 함께 두고(`syncSession.owner`), 다른 탭에서 계정이나 암호 구문이 바뀌면 버린다. 다른 계정이 다녀간 뒤 돌아온 계정은 없는 항목을 삭제로 보지 않고 다시 받는다.
- 동기화는 `429`를 받으면 서버가 말한 시간만큼 기다리고 계속한다(플로우 900개가 31초에 한 번에 끝나는 것을 실제 제한값으로 확인). 서버가 거절한 항목은 `report.refused`에 이름과 함께 담긴다.
- 결제 확인 응답은 사용자 정보를 다시 읽어 만든다(결제 직후 "무료"로 보이던 문제). 관리자 목록은 `offset`으로 이어 보고, 통계의 하루는 한국 시간 기준이다.
- **녹화 변환**(`packages/core/src/record.ts`): Windows 녹화는 `keyboard: true`, `doubleClickMs: 500`으로 부른다. 400ms 넘게 누른 키는 누름·대기·뗌, 그동안의 다른 키와 Shift도 따로 누르고 뗀다. 글자 하나만 입력되면 키 단계(체크박스의 스페이스, 게임의 1). Android는 키보드가 글자를 알려 주므로 이 옵션을 쓰지 않는다. 짧은 클릭 뒤의 대기는 누른 때부터 센다.
- 남긴 것: 드래그 중에 누른 키와 오른쪽 버튼을 누른 채 왼쪽 클릭은 동시에 재생되지 않는다. 마우스를 올려 두기만 한 움직임은 녹화하지 않는다. 짧게 누른 글자 두 개 이상이 1초 안에 이어지면 글자 입력으로 저장된다(게임에서는 키 단계로 바꿔야 함). 예약이 있는 플로우는 두 번째 기기에도 켜진 채로 내려와 두 기기에서 모두 실행될 수 있다. 앱 안에 비밀번호 변경 화면은 없다(재설정 메일로 변경).
- 릴리스(2026-12-23 22:59 KST 완료): main 3ffb6fb(PR 80), Windows 실행 51347471946(서명 5개), Android 실행 51347476448(versionCode 53, 에뮬레이터 6단계 통과, 첫 화면 2.4초), R2 `latest.json` 1.5.2와 파일 5개 SHA-256 일치, Play 업로드 51349210104 후 프로덕션 제출(Google 심사 대기).

## 7-30. 예약·트리거, Android 녹화, 템플릿 전수 대조 → 1.5.3 (2026-12-24)
- 방식: 편집기가 저장하는 값과 각 엔진의 동작을 하나씩 대조(Robolectric 두 SDK, 가짜 시계, Rust 시험, Chromium).
- **간격 예약의 시작 시각**: Android `Scheduler.nextInterval`이 Windows `schedule.rs` `from_trigger`와 같은 규칙을 쓴다(시작 전이면 시작 시각, 지났으면 시작 + 간격의 배수). 시작 시각이 있으면 WorkManager 주기 작업 대신 한 번짜리 예약을 이어 붙인다(주기 작업은 지난 실행이 끝난 때부터 세어 매일 조금씩 밀림). 1.5.2 이하에서 저장한 것은 앱이 다시 시작될 때 한 번 다시 맞춘다(`anchored:` 표시).
- **놓친 시각**: cron 예약은 30분 이내로 놓쳤으면 한 번 실행한다(Windows `Cron::missed`, Android `CATCH_UP_MS`). 더 늦으면 건너뛰며 기록은 남지 않는다(다음에 할 일).
- **두 기기**: 처음 받는 자동 시작 플로우와 복제본은 이 기기에서 꺼진 채로 들어온다(`pausedTriggers`는 기기별). "실행 대상"에 없는 기기에는 등록하지 않는다(`armedFlows(…, platform)`, `startsHere`). Android에서 실행할 수 없는 단계가 있는 플로우는 예약기에 넣지 않는다.
- 일시정지된 실행 때문에 예약이 시작되지 못하면 알림을 한 번 보낸다(Android `run_blocked_by_paused`, Windows `runs.rs` `NOTICED`).
- **Android 녹화**(`Recorder.kt`): 비밀번호 칸은 `isPassword`뿐 아니라 입력 유형과 "이번 녹화에서 비밀번호였던 칸"(포커스를 받을 때, 화면을 누르기 직전에 훑어 기억)으로도 판단한다(`isSecret`, `rememberPasswordFields`). 어느 칸인지 모르는 이벤트는 마지막 포커스를 따른다. 터치마다 그 순간의 화면 크기를 함께 저장하고(`screen`) `record.ts`가 그것으로 비율을 계산한다. 앱을 누른 뒤 0.7초 안에 앱이 스스로 넣은 글자는 기록하지 않는다. 20,000개에 이르면 녹화를 끝내고 앱을 앞으로 가져온다.
- 템플릿 안의 문구는 `apps/web/src/lib/templateTexts.ts`로 번역한다. 새 템플릿에 알림·질문·입력 글이 있으면 여기에 추가해야 시험이 통과한다. 정한 시간만 도는 템플릿은 `repeatFor`를 쓴다(실행 제한으로 끝나면 "실패"로 표시됨).
- 남긴 것: Android 녹화에서 홈·뒤로 스와이프는 기록되지 않고, 길게 눌러 끌기와 두 손가락 벌리기는 다르게 재생되며, 연속으로 빠르게 쓸어 넘기면 일부가 빠질 수 있다. 놓친 예약의 기록과 "다음 실행 시각" 표시가 없다. 브라우저에서는 예약과 단축키가 작동하지 않는다. 서로 다른 플로우 둘이 같은 시각에 시작하면 동시에 실행된다.
- 릴리스(2026-12-24 00:14 KST 완료): main c511b2c(PR 81), Windows 실행 51362847916(서명 5개), Android 실행 51362854156(versionCode 54, 에뮬레이터 6단계 통과, 첫 화면 3.9초), R2 `latest.json` 1.5.3과 파일 5개 SHA-256 일치, Play 업로드 51365457418, 프로덕션 제출 51365787177(Google 심사 대기). 20:00부터 배포 네 번 동안 운영 API 오류와 5xx 0건.
- 공개 뒤 회귀 검사(00:15~00:30): 긴급 수정이 필요한 문제는 없었다. 좁은 회귀 두 건은 다음 버전(1.5.4)용 초안 PR로 고쳐 두었다: (1) Windows 녹화에서 글자 하나가 키 누름으로 저장되면서 프랑스어 자판의 숫자패드와 한글 입력 상태에서 다른 글자가 나올 수 있음 → 숫자패드는 `Numpad5`처럼 저장(`pad`), 한중일 자판의 글자 하나는 글자로 저장(`cjk`). (2) 시계를 고치거나 시간대를 옮기면 이미 실행한 시각을 놓친 것으로 보고 한 번 더 실행할 수 있음 → `schedule.rs` `missed`가 마지막 실행을 확인. 남긴 것: 일부 앱은 일반 입력칸에도 "보이는 비밀번호" 유형을 써서 Android 녹화에서 `{{secret:…}}`로 가려질 수 있다(개인정보 보호를 우선함).

## 7-31. 확장창 점검 보고 21건, 이용자 시험, 세 엔진 대조 → 1.5.4 (2026-12-25)
- 방식: 브라우저 확장창의 점검 보고(21건)에 더해 네 갈래로 나누어 시험했다(공개 사이트 721쪽, 다섯 이용자처럼 쓰는 웹 앱, 세 엔진 차등 시험 약 30만 건, Windows·Android 셸과 API). 나온 문제는 재현한 뒤 고치고 회귀 시험을 붙였다.
- **시작 화면**: `index.html`에 로고를 넣어 스크립트를 읽는 동안에도 화면이 비지 않는다. 8초 안에 시작하지 못하면(`main.tsx` `SLOW_START_MS`, 저장소 무응답) 안내와 새로고침 단추를 보여 주고, 늦게라도 답이 오면 그대로 시작한다. 실행 기록은 첫 화면을 그린 뒤에 읽고(`store.ts` `loadRuns`, `runsLoaded`), 메모리에는 이벤트 없이 둔다(`stored`). 이벤트가 필요하면 `runEvents(run)`을 쓴다. 메모리의 실행 기록을 그대로 `db.put`하지 말 것(이벤트가 지워짐).
- **실행 기록**: 네이티브 실행은 시작할 때 `running`으로 저장한다(`startRun`). 앱이 다시 켜졌을 때 실행 중이 아니면 "실행 중 앱이나 기기가 꺼짐"으로 닫는다(`settleUnfinished`). Android에서 화면이 없을 때 끝난 실행은 앱이 파일에 적어 두고 `runs_finished`로 넘긴다(받은 것은 `ack`, `run/FinishedRuns.kt`). 페이지가 끝을 들었는지는 이벤트 리스너가 붙어 있었는지로 판단한다.
- **Android 위치 고르기**: 떠 있는 작은 막대("위치 선택"/"취소")가 먼저 나오고 AutoFlow는 뒤로 물러난다. 다른 앱을 연 뒤 막대를 눌러야 십자선이 나온다. 고르는 동안 앱 화면이 닫혀도 접근성 서비스에서 계속되고, 새 화면에는 좌표를 알려 준다(`announceLatePicks`).
- 질문 창이 떠 있을 때 접근성을 끄면 "아니요"로 치지 않고 권한 오류로 끝난다. WebView가 없거나 오래된 휴대폰에는 12개 언어 네이티브 안내가 나오고 "다시 시도"가 검사를 다시 한다(`MainActivity.load`, `res/layout/no_webview.xml`).
- **클릭 간격**: 쉬움 모드(`flow.mode === "easy"`, 사람처럼 움직이기 꺼짐)에서 클릭·키·글자 바로 뒤의 대기는 그 동작에 걸린 시간을 뺀다. 간격은 클릭 시작에서 다음 클릭 시작까지다(`waitAfterInput`, 세 엔진 동일). 일부러 길게 누르는 시간은 빼지 않는다. 전문가 모드의 대기는 그대로다.
- **호출한 플로우의 오류 점프**: `goto`는 그 플로우 안에서만 뛴다(`runTopLevel(steps, under)`). 전에는 부른 쪽의 같은 이름 단계로 뛰어 단계를 건너뛰었다. 적합성 시험 `called-flow-error-jump-stays-inside`.
- **승인**: Rust 위험 검사가 눈에 보이지 않는 문자(U+FEFF) 뒤의 `secret:`을 놓치던 것을 JavaScript 공백 기준으로 맞췄다(`risk.rs`).
- Keyforge(`remap.rs`): 휠과 길게 누르기에서도 레이어가 바뀌고, 같은 단추에 두 번 누르기와 길게 누르기를 함께 둘 수 있다.
- Windows는 플로우가 도는 동안 유휴 절전을 막는다(`windows/power.rs`, 일시정지 중에는 풀림).
- **Android 앱에서는 라이선스를 팔지 않는다**(`lib/licenseSales.ts`). 가격과 구매 링크가 앱 안에 있으면 Google Play 결제 정책 위반이다. 이미 가진 라이선스는 로그인이나 번호 입력으로 쓴다. 웹과 Windows는 그대로다.
- 새 플로우를 구경만 하고 나가면 다음 새 플로우를 만들 때 자리를 내준다(`lib/freshFlow.ts`, 편집기에서 하나라도 바꾸면 `touched`로 제외). 같은 이름이 있으면 번호를 붙인다.
- 전문가 편집기: 단계가 10개 이상이면 찾기와 모두 접기 막대가 나온다(`FlowFinder.tsx`, Ctrl+F). 단계 검색은 `STEP_WORDS`의 다른 말도 찾는다.
- 서버: 2100년 이후의 이용 기한을 거부하고, 결제사가 결제됐다고 한 주문은 처리에 실패해도 만료시키지 않는다(`settle_failed`, 관리자 주문 목록에 이유가 보임). 계정 내보내기는 나누어 보내고 계정마다 한 번에 하나만 받는다. 다운로드 수에서 로봇과 미리 불러오기를 뺀다(증가 속도가 느려 보일 수 있음). 템플릿 승인·삭제도 관리자 기록에 남는다. 계정을 지우면 결제되지 않은 주문과 관리자 기록에서도 이메일을 지운다.
- 출시 전 독립 검토 두 번에서 나온 26건 가운데 25건을 고쳤다(예: 24시간으로 늘린 자동 클릭이 횟수 제한으로 일찍 끝남, 30일 넘은 주문의 환불 재시도 중단, 시작 직후 `runs_finished`가 큰 답을 한 번에 넘김 → 8개씩).
- 남긴 것: 화면 낭독기(TalkBack)로는 십자선에서 위치를 고를 수 없다. (놓친 예약 기록과 연습용 양식은 1.5.5에서 해결, 7-32)
- **보류**: 이미 지워진 계정의 이메일을 과거 주문·관리자 기록에서 지우는 마이그레이션은 운영 데이터를 되돌릴 수 없게 바꾸므로 넣지 않았다. 소유자가 승인하면 `009_forget_deleted_accounts.sql`로 다시 만든다(1.5.4부터 지우는 계정은 즉시 지워짐).
- 사이트: 템플릿 이름·분류·위험 표시는 앱의 번역 파일에서 가져온다(`apps/site/src/app-text.ts`, 사이트에 따로 두지 말 것). 새 소식 요약은 `store/whatsnew`를 12개 언어로 보여 준다. 릴리스마다 whatsnew를 쓴 뒤 `node scripts/tools/site-notes.mjs`를 실행해야 `check-listing.mjs`가 통과한다. 다운로드를 누르면 다음에 할 일을 보여 주고(`after.ts`), 없는 주소 화면은 언어별이다.
- 릴리스(2026-12-25 17:58 KST 완료): main ef6b778(PR 82), Windows 실행 51757214957(서명 5개), Android 실행 51757217111(versionCode 55, 에뮬레이터 6단계 통과, 첫 화면 5.1초), R2 `latest.json` 1.5.4와 파일 5개 SHA-256 일치, Play 업로드 51758712544, 프로덕션 제출 51758998213(Google 심사 대기). 배포 동안 운영 API 5xx 0건.

## 7-32. 미점검 화면 전수 조작, 놓친 예약, 커뮤니티 Atlas, 휴대폰 상단 → 1.5.5 (2026-12-25)
- 방식: 1.5.4까지 직접 조작하지 않았던 화면(설정, Keyforge, 계정·동기화, 관리자, 커뮤니티 Atlas, 기록, Copilot, Studio)을 로컬 API와 가짜 AI 서버로 시험했고, 처음 쓰는 다섯 사람의 여정(휴대폰, 엑셀, 게임, 독일어, 키보드만)도 따라가 보았다. 나온 13건과 변경분 독립 검토 두 번 26건, 여정 시험 12건을 고치고 회귀 시험을 붙였다(`lib/round-1225b.test.tsx`).
- **AI 키는 서버마다 따로 저장한다**(`lib/ai.ts` `keyName`: 목록에 있는 제공사는 `ai:<id>`, 그 밖의 주소는 `ai:custom:<host>`). 전에는 주소를 바꾸면 OpenAI용으로 저장한 키가 새 주소로 전송됐다. 1.5.4에서 사용자 지정 서버에 쓰던 키는 처음 쓸 때 한 번 옮긴다(`moveCustomKey`, 표시 `kv ai:perServer`). 키를 읽을 때는 `storedKey(ai)`만 쓴다.
- **놓친 예약**(`lib/missedRuns.ts`): 1분마다 예정 시각과 실행 기록을 견주어, 기기가 꺼졌거나 잠들어 시작하지 못한 예약을 `reason: "missed"`인 실패 기록으로 남긴다. 55분보다 잦은 예약은 보지 않는다. Android는 늦게라도 다음 예정 시각 전에 시작했으면 놓친 것으로 치지 않는다(정확한 알람 권한이 없으면 몇 시간 늦을 수 있음). 휴식 시간(cooldown) 때문에 건너뛴 것도 제외한다. 성공률, 7일 실행 수, 마지막 실행에는 세지 않는다. 기록을 지우면 `schedulesSeen.ts`가 그 시점부터 다시 센다.
- **연습용 양식**(`lib/practiceForm.ts`): 표 플로우를 연습하면 열 이름이 붙은 입력 양식에 한 줄씩 채워진다. Alt+Tab, Ctrl+Enter는 칸 이동으로 치지 않는다.
- **커뮤니티 Atlas**: "내 템플릿"에서 게시를 취소할 수 있다(개인정보처리방침에 약속돼 있었지만 화면이 없었음). 별점을 줄 수 있고, 추가하기 전에 링크·파일과 같은 검토 창이 나온다. 스스로 시작하는 플로우는 꺼진 채로 들어온다(`saveImportedFlow(flow, { keepOff })`). 관리자 화면에 신고·첫 검토 대기 목록이 생겼고 내용을 보고 결정한다(`ReportsCard`). 빈 플로우는 게시할 수 없다.
- **표를 바꿔도 같은 칸에 입력한다**(`lib/table.ts` `refit`). 전에는 열을 자리 순서로만 이어서, 열 순서가 다른 표를 붙이면 이름 칸에 금액을 넣고도 "완료"로 끝났다. 이제 제목(그대로 → 대소문자·빈칸 무시 → 변수 이름)으로 짝을 찾고 남는 열만 자리 순서로 잇는다(`TableDialog.tsx`). 원칙은 "확실하지 않으면 양식의 칸을 건드리지 않는다"이다: 새 표에 없는 열은 그 칸을 비워 두고(Tab은 그대로), 새로 생긴 열은 사용자가 체크해야 입력하며, 사용자가 체크를 끈 열만 Tab까지 뺀다. 이름이 바뀐 열은 그 반복 안에서 따라 바꾸고, 밖에서는 같은 이름을 채우는 다른 단계가 없을 때만 바꾼다. 복사한 반복은 자기 표를 따로 갖는다. 손으로 만든 단계가 빠진 열을 쓰면 알린다(`stillUsed`). 이 부분을 고칠 때는 입력창부터 실행까지 확인하는 `lib/tableChange.test.tsx`를 먼저 돌릴 것.
- **최근 삭제한 항목**(`lib/trash.ts`): 삭제한 플로우를 이 기기에 30일(최대 500개) 보관한다. 동기화·백업·공유에는 들어가지 않고 "모두 지우기"로 함께 지워진다.
- 쉬움 모드에 무작위 추가 대기(`EasyModel.jitterMs`)와 위치 추가 단추가 생겼다. 녹화한 묶음을 고른 채 "반복"을 누르면 그 묶음을 감싼다. 실행 기록은 단계가 한 일을 문장으로 보여 준다(`runTrace.ts` `stepSentences`). 연습 화면에서는 완료 알림을 띄우지 않고, 실패 알림은 15초 뒤 닫힌다.
- 메뉴의 제품 이름 옆에 무엇인지 짧게 적었다(`nav.*.sub`, 예: Ledger · 실행 기록).
- 숫자 칸은 범위를 넘으면 가까운 한계값이 된다(전에는 400을 치면 40이 저장됨). 손대지 않은 값은 그대로 둔다.
- 휴대폰: 상단 바에서 언어와 테마를 "더보기"로 옮기고, 편집기의 덜 쓰는 단추도 "더보기"로 묶었다(네 줄 → 한두 줄, `.wide-only`/`.phone-only`). 설정 화면이 모든 언어에서 360px에 맞는다. Keyforge 자판 그림은 옆으로 밀어서 본다.
- 목록은 보던 자리와 필터로 돌아온다(`Shell.tsx` `positions`, 방문 기록마다). 카드 아무 곳이나 누르면 열리고, 선택 중에는 선택된다. 기록 삭제를 되돌릴 수 있다. 명령 찾기는 낱말 순서와 강세 부호를 가리지 않는다.
- Keyforge: 앱 규칙은 `.exe`가 없어도 맞는다(Rust `app_key`, TS `appKey`). 여러 줄 상용구, 프로필 복제, 레이어 이름 바꾸기, 짧은 상용구에 가려지는 것 알림(`hidden`).
- 다른 플로우나 Keyforge가 쓰는 새 플로우는 자리 비우기(`freshFlow`)에서 지우지 않는다. 일시정지 시간은 남은 시간 계산에서 뺀다.
- 사이트: 첫 화면 아래에 실제 앱 화면(PC·휴대폰)을 언어별로 넣었다. 편집기 모양이 크게 바뀌면 `apps/site/scripts/app-shots.mjs`로 다시 찍는다(그림은 저장소에 들어 있어 빌드에는 브라우저가 필요 없음). `data-entry` 안내글은 엑셀 기준으로 다시 썼다.
- 남긴 것: 화면 낭독기(TalkBack) 위치 고르기, 커뮤니티 템플릿의 연습 화면 미리 보기.
- 릴리스(2026-12-25 19:36 KST): main afd9ca1(PR 83), Windows 실행 51770017132(서명 5개), Android 실행 51770019405(versionCode 56, 에뮬레이터 6단계 통과, 첫 화면 3.4초), R2 `latest.json` 1.5.5와 파일 5개 SHA-256 일치. Play에는 올리지 않았다(같은 날 밤 1.5.6을 한 번만 제출해 심사가 다시 시작되는 횟수를 줄임).

## 7-33. Android 첫 사용, 휴대폰 홈, 전 기능 회귀 시험 → 1.5.6 (2026-12-25)
- **마우스가 있는 곳 클릭**: 쉬움 모드에 추가했다(`EasyModel.atCursor`, 클릭 단계의 대상이 `current`). PC 오토 클리커에서 가장 흔한 방식인데 전문가 모드에서만 가능했다. Windows에서는 "F6 하나로 시작·중지"를 바로 제안한다. Windows 엔진은 이 대상이면 마우스를 옮기지 않고 그 자리에서 누른다(`backend.rs`). Android에는 포인터가 없어 선택지가 나오지 않는다. 1.5.5 이하에서 이 플로우를 열면 전문가 모드로 보인다.
- **Android 시작 막대**(가장 큰 변화): 앱에서 "실행"을 누르면 누르기·입력이 있는 플로우는 바로 시작하지 않는다. AutoFlow가 뒤로 물러나고, 다른 앱 위에 "앱을 연 뒤 시작을 누르세요"와 "▶ 시작"/"✕"가 있는 작은 막대가 뜬다. 원하는 앱을 연 뒤 시작을 누르면 카운트다운 없이 돈다. 전에는 3초 뒤에 무조건 시작해서 AutoFlow 자기 화면을 누르는 일이 흔했다(Windows는 창을 최소화하지만 Android에는 그런 처리가 없었음).
  - 구현: 웹이 `run_start`에 `bar: true`를 보내고, `RunManager.start`가 `Active.waiting` 상태로 `Overlays.awaitStart`를 기다린다. 답에 `waiting: true`가 있으면 실행 막대에 "앱을 연 뒤 ▶ 시작을 누르세요"가 나온다. 실행 시간은 시작을 누른 때부터 센다.
  - 기다리는 동안에는 정지(■) 단추, 화면 켜 두기, 보호 화면 실패 처리가 적용되지 않는다. 시작하기 전에 취소하면(막대의 ✕, 앱의 중지, 알림, 단축키, 30분 경과) 기록을 남기지 않는다. 기다리는 중에 실행을 다시 누르거나 예약·단축키가 같은 플로우를 시작하면 새 실행이 그 자리를 대신한다. 막대를 띄울 수 없으면 예전처럼 카운트다운 뒤 시작한다.
  - 접근성을 막 켠 뒤에는 AutoFlow 바로 뒤에 Android 설정이 깔려 있고 그 위에서는 누를 수 없으므로, 물러난 자리가 보호 화면이면 홈으로 간다(`AutoFlowNativePlugin.leave`). "화면에서 선택"도 같다.
  - 첫 동작이 "앱 실행"인 플로우와 트리거로 시작한 실행은 막대 없이 그대로다. 끝나면 짧은 안내(Toast)로 알린다.
  - 에뮬레이터 여정 시험에 "run over another app" 단계를 넣었다(막대 → 시작 → 다른 앱 위에서 누르기 → ■ → 기록 확인 → 두 번째는 앱에서 중지 → 기다리는 중 다시 실행 → 막대의 ✕).
- **접근성을 켠 뒤 이어서 실행**(`components/AccessibilityNeeded.tsx` `runWhenAccessible`): 실행을 눌렀는데 접근성이 꺼져 있으면 그 플로우를 localStorage `af.runAfterA11y`에 15분 동안 기억하고, 켜고 돌아오면 "지금 실행할까요?"를 묻는다. 화면이 그사이 닫혔다 다시 열려도 이어진다. 묻지 않고 실행하지는 않는다.
- 휴대폰 쉬움 편집기: 종류 고르기를 세 칸 타일로 줄여 위치 지정이 첫 화면에 들어온다. Android에서는 "화면에서 선택"이 먼저이고 마우스 단추 선택은 숨긴다(PC에서 만든 플로우가 다른 단추를 쓰면 보임).
- 휴대폰 홈: 플로우가 있는 사람에게는 즐겨찾기·최근 플로우가 맨 위에 온다(`.page.home.used`).
- 표 반복 카드는 식 대신 열 이름을 보여 준다(`lib/table.ts` `tableStep`). 새 플로우의 첫 키는 기본값 Space를 대신한다(`freshFlow.ts` `isFresh`).
- 화면 낭독기(TalkBack)를 쓰면 십자선 화면에서 손가락이 멈춘 자리를 읽어 주고, 두 번 두드리면 그 자리가 선택된다(`a11y/Overlays.kt` `showCrosshair`, 호버와 클릭으로 처리). 에뮬레이터에 TalkBack이 없어 **실기기 확인이 필요하다**.
- 출시 전 전 기능 회귀 시험(단계 34종, 트리거 8종, 표, 라이브러리, Keyforge, 기록, 설정, 화면 크기 3종, 오프라인·저장소 가득 참·플로우 500개)에서 출시를 막을 문제는 없었고, 작은 결함 7건과 제안 2건을 고쳤다. 실행 중 시각을 바꾸면 연습 실행이 끝나거나 소요 시간이 음수가 되던 것(`engine.ts` `runClock`, 실행 시작 시각 + 단조 시계), 읽을 수 없는 cron을 문제 목록에 표시(`lint.cronInvalid`), 날짜가 없는 손으로 쓴 파일도 가져오기 등이다.
- 태블릿과 가로로 든 휴대폰(641–900px)도 상단 바가 한 줄이고 언어·테마는 "더보기"에 있다.
- Keyforge 프로필 하나를 파일로 내보내고 가져온다(`autoflow.profile`). 가져온 것은 꺼진 채로 들어온다.
- **릴리스(1.5.6)**: PR 84(병합 33b8387), Windows 실행 51782324421(서명 5개), Android 실행 51782327018(versionCode 61, 에뮬레이터 7단계 통과), 다운로드 서버 21:22 KST. Play에는 내지 않고 1.5.7로 대신했다.

## 7-34. Android 다시 실행 막대 → 1.5.7 (2026-12-25)
- 시작 막대에서 시작한 실행이 끝나거나 ■로 멈추면 같은 자리에 "시작을 누르면 다시 실행합니다" 막대가 다시 나온다(`RunManager.offerAgain`, `StartRequest.again`). 반복할 때마다 AutoFlow로 돌아갈 필요가 없다. 실패로 끝났거나, AutoFlow·보호 화면이 앞에 있거나, 같은 플로우가 이미 돌고 있거나, 실행 중에 AutoFlow로 한 번이라도 돌아왔으면(`Active.returned`, 그사이 플로우를 고쳤을 수 있어 옛 내용으로 다시 실행하지 않음) 나오지 않는다. AutoFlow로 돌아오면(`handleOnResume` → `withdrawAgain`) 저절로 사라지고, 30분이 지나도 사라진다.
- 다시 실행은 새 실행 번호로 시작하고 웹에는 `triggerRun`(`source: "manual"`, `waiting: true`)으로 알린다. 막대에서 기다리는 실행은 시작을 눌러야 기록에 저장된다(`runner.ts` `begin`의 `waiting`). 기다리는 동안 Android가 앱을 닫아도 "중단됨" 기록이 남지 않는다.
- 새 실행은 이전 실행이 끝났다고 서비스에 알리기 **전에** 만든다. 뒤에 만들면 백그라운드에서 포그라운드 서비스를 다시 켜는 것을 Android 12 이상이 거부한다.
- 에뮬레이터 여정 시험(`journey.mjs`)은 새 화면이 그려진 뒤에 누른다. 바쁜 에뮬레이터에서 이전 화면을 눌러 한 번 실패했다(실행 51784247174). 재시도는 넣지 않았으므로, 누름이 사라지는 앱 결함은 그대로 실패로 드러난다.
- **릴리스(1.5.7)**: PR 85(병합 5efb4d0), Windows 실행 51787293173(서명 5개), Android 실행 51787295426(versionCode 66, 에뮬레이터 7단계 통과, 첫 화면 2.98초, 멈춤·강제 종료 0건), 다운로드 서버의 파일 5개 SHA-256 일치, Play 프로덕션 제출 22:01 KST(심사 대기, 실행 51788938234).

## 7-35. 다섯 영역 단점 점검 105건 → 1.5.8 (2026-12-26)
- 방식: 웹 앱, Android, Windows·엔진, 사이트·API, 경쟁 제품 비교를 따로 점검해 105건을 얻었다(일부 중복). 각 영역은 별도 작업 폴더에서 고친 뒤 합쳤고, 합친 코드를 참여하지 않은 검토자가 다시 보았다.
- **플로우 전체 반복·속도**(`lib/steps.ts` `repeatAll`, `changeSpeed`, `FlowSettings.tsx` `Playback`): 최상위 단계를 반복 하나로 감싸고 풀며, 한도는 올리기만 한다(`repeatLimits`). 오류 시 다른 단계로 건너뛰는 플로우는 감쌀 수 없다. 녹화가 끝나면 이 설정이 열린다(`?step=__flow`).
- **전문가 편집기**: Shift로 같은 목록의 단계를 여러 개 고른다(`siblingRange`). Delete 등 단축키는 마지막으로 누른 단계가 아니라 **포커스가 있는 단계**에 작동한다. 위·아래 이동은 열린 반복 안으로 들어가고 끝에서 나온다(`placeBeside`). 실행 취소 기록은 편집기를 떠났다 돌아와도 플로우가 그대로면 이어진다(`Editor.tsx` `left`, `sameWork`). 변수 이름을 바꾸면 칸을 벗어날 때 단계도 따라 바뀐다(`renameVariable`).
- **쉬움 모드**: 스와이프(`kind: "swipe"`, `drag`+`wait`), 키 누르고 있기(`EasyKeys.holdMs`, 누름·대기·뗌), 위치별 대기(`EasyPoint.waitMs`). 새 파일 형식은 아니며, 1.5.7 이하에서는 이런 플로우가 전문가 모드로 열린다.
- **Windows 정지·일시정지 키**(`run_keys.rs`): 전에는 시작 키나 트리거가 있는 플로우의 키만 등록되어, "실행"으로 시작한 플로우의 정지 키가 작동하지 않았다. 이제 실행이 자기 키를 등록하고 끝나면 돌려준다. Shift·Ctrl·Alt·Win을 누른 상태에서도 작동한다. 여러 플로우가 같은 정지 키를 써도 된다.
- **Windows 엔진**: 짧은 대기는 마지막 20ms를 고해상도 타이머로 맞춘다. 실행 시각은 시작 시각+단조 시계라 PC 시계를 고쳐도 한도가 틀어지지 않는다. 이미지 찾기는 평균 색과 명암 차이가 크면 같은 그림으로 보지 않는다(`imagematch.rs` `Tint`). 일시정지하면 누르고 있던 버튼을 놓는다. 단축키·제스처로 시작하면 기본값 3초 카운트다운을 건너뛴다. 녹화하는 동안 창을 최소화한다. 배경 오류는 `autoflow.log`에 남는다.
- **Android 녹화**(`Recorder.kt`, `TouchBurst`): 누르기 사이 대기는 180ms에서 300ms로 늘었고 이용자의 박자를 따라간다. 전에는 1초에 세 번쯤 누르면 절반이 빠졌다. 긴 연속 누르기는 멈춘 뒤 한꺼번에 앱에 전달되고, 놓친 수는 `record_stop.missed`로 알린다. 녹화를 시작하면 AutoFlow가 물러나고 "● 녹화" 막대를 눌러야 시작하므로, 앱을 찾아가는 동작은 녹화되지 않는다. 빨간 막대를 누르면 끝나고 저장된다(`recordingEnded` 이벤트).
- **Android 안내**: 첫 실행이나 자동 시작 플로우를 켤 때 알림 권한을 이유와 함께 한 번 묻는다(`lib/notices.ts`). 예약에도 접근성 꺼짐 경고가 나온다. 화면이 꺼져 있으면 잠금처럼 실패한다(전에는 성공으로 끝났다). 자주 나오는 실패 이유 11가지와 단계 이름은 휴대폰 언어로 나온다(`RunTexts.kt`).
- **Android 화면 위 단추**: ■ 아래에 일시정지, 막대와 단추는 옮긴 자리를 세로·가로별로 기억한다. 글자가 커도 ✕가 48dp를 유지한다. 녹화하거나 위치를 고르는 동안에는 예약 플로우가 시작되지 않는다. 위치는 한 번에 20개까지 고른다(`pickManyOnScreen`).
- **기록과 라이브러리**: 실행 기록 5,000건을 보관하고 최신 300건만 자세한 이벤트를 갖는다(`DETAILED_RUNS`). 백업 가져오기는 취소할 수 있고 30초 안에 되돌릴 수 있다. 즐겨찾기·폴더·태그는 수정 시각을 바꾸지 않는다. 버전 기록은 트리거·변수·한도 변경도 남긴다(`sameBehaviour`).
- **동기화**: "이 기기에서 기억"을 켜면 꺼낼 수 없는 키를 IndexedDB에 두고 스스로 동기화한다(`lib/autoSync.ts`, 기본 꺼짐). 7-29의 "키는 탭 메모리에만 있다"와 "비밀번호 변경 화면이 없다"는 더 이상 맞지 않는다.
- **API**: 로그인 실패 한도를 계정+주소별로 나누어, 이메일만 아는 사람이 주인의 로그인을 막을 수 없다. 메일은 받는 주소별·요청 주소별(`mailIp`)·전체(시간당 300통) 한도가 있다. 결제가 확정되면 라이선스 번호가 든 구매 메일을 한 번 보낸다. 관리자 화면에 계정·매출 요약, 공유 링크 삭제, 신고 내용이 추가되었다. DB 마이그레이션은 없다.
- **사이트**: CSP에서 `cloudflareinsights.com`을 뺐다(방침은 제3자 분석이 없다고 말한다). 대시보드에서 Web Analytics를 끄는 것은 소유자의 일이다. sitemap 날짜는 `content/lastmod.json`이 정하며, 사이트 글을 바꾸면 `UPDATE_LASTMOD=1 SKIP_OG=1 pnpm --filter @autoflow/site build`로 갱신해 함께 커밋한다.
- 남긴 것(이유): 환불 표시·채널 키 변경 시 진행 중 결제·이메일 주소 변경·계정 정지(DB 마이그레이션과 결제 규칙 결정 필요), 창 상태 조건과 이미지 옆 클릭, JSON 추출 함수(세 엔진의 파일 형식 변경), 트레이·빠른 설정 타일·바탕 화면 바로 가기로 실행, 기존 플로우에 이어서 녹화, 알림 내용 사용(일회용 번호가 새어 나갈 위험), 클립보드 복원, 전체 일시 중단.
- 녹화기가 앱에 다시 전달한 누름이 느린 휴대폰에서는 녹화기 창에 되돌아와 한 번 더 녹화될 수 있었다(에뮬레이터 여정의 새 단계 "record over another app"이 잡음). 이제 위치와 Android의 접근성 표시로 알아보고, 녹화하지 않고 다시 보낸다(`Recorder.cameBack`).
- 데스크톱 시험에서 `AppState`를 만들면 안 된다. 메뉴 부품이 딸려 와, 매니페스트가 없는 시험용 실행 파일이 진짜 Windows에서 시작하지 못한다(0xc0000139). Wine에서는 드러나지 않는다.
- 초안 PR에 푸시하고 곧바로 "검토 가능"으로 바꾸면, 건너뛰는 실행이 진짜 CI를 취소할 수 있다. 다음 푸시에서 다시 돈다.
- **릴리스(1.5.8)**: PR 86(병합 3efa5b8), Windows 실행 51908495956(서명 5개), Android 실행 51908498059(versionCode 71, 에뮬레이터 8단계 통과, 첫 화면 4.7초, 앱 멈춤·강제 종료 0건), 다운로드 서버의 파일 5개 SHA-256 일치, Play 프로덕션 제출 2026-12-26 15:36 KST(심사 대기, 실행 51910070908).

## 8. 러너 메모
- 회사 PC 러너(FELIXLEE*)는 2026-11-25 현재 **`ghrunner` 계정**으로 동작(예전엔 LocalSystem). WiX ICE 검사는 LocalSystem에서만 되므로 `windows.yml`이 그 외 계정에서는 `-sval`로 MSI를 만듦(7-10). 전체 ICE 검사를 되살리려면 러너 서비스를 LocalSystem으로 바꾸면 됨. Rust는 `CARGO_HOME=C:\Rust\cargo`
- 집 PC 러너는 C 드라이브가 가득 참 → 정리 전까지 Windows 릴리스는 `runner_label: OFFICE`
- PowerShell 7 없음 → 워크플로는 `shell: powershell`, 출력 파일은 `[IO.File]::AppendAllText`

## 9. 남은 작업 후보 (다음 채팅)
- Android Scenes/픽셀(MediaProjection) 지원
- 실결제 1건(₩9,900) 후 PortOne 콘솔에서 취소로 끝까지 검증
- ~~Play 선언 심사 완료 후 `play-upload.yml submit`~~ → 2026-11-24 16:28 KST 제출 완료(7-5). Play 심사 결과(출시됨/거부)만 Console에서 확인
- 집 PC 러너 디스크 정리, Google 서비스 계정 키 교체, Cloudflare API 토큰 교체(2026-11-19 채팅에 노출 → 새 토큰으로 GitHub 시크릿 `CLOUDFLARE_API_TOKEN` 갱신)
- 7-9 보류 항목 중 남은 것: 메이저 의존성(React 19·vite 8·vitest 5·zod 4) 이행 (단계 타임아웃 선점·lazy 분할은 1.2.0에서 완료)
- 1.2.0 실기기 확인: Windows 트레이/알림/이미지 가져오기, Android 예약·알림·이미지 가져오기·백업 내려받기

## 7-36. 다른 프로그램에 있고 우리에게 없던 기능 → 1.6.0 (2026-12-29)

- **새 위치 종류 두 가지**(`packages/core/src/schema.ts`): `calc`(실행할 때 식으로 계산하는 위치, 예 `found[0] + 40`)와 `near`(찾은 이미지 가운데에서 dx·dy만큼 떨어진 곳). 기존 `image`에 필드를 더하지 않고 종류를 새로 만든 이유는, 1.6 이전 앱이 모르는 필드를 조용히 버리고 엉뚱한 곳을 누르지 않고 플로우를 거절하게 하려는 것이다. `calc`에서 빈 값이나 null이 계산에 들어가면 오류로 멈춘다(이미지를 못 찾았을 때 40 위치를 누르는 일 방지).
- **식 함수**: `windowActive(q)`·`windowOpen(q)`(뒤의 것은 Windows만), `json(글, 경로)`, `extract(글, 패턴)`. 세 엔진이 같은 답을 내는지는 `packages/core/fixtures/engine/functions.json`(194건)을 세 엔진 시험이 함께 읽어 확인한다. 조건 편집기의 "창 확인"은 식 안에 `windowActive("…") && (나머지)`로 저장되고 `window-cond.ts`가 나누고 합친다.
- **이어서 녹화**: 전문가 편집기의 + 메뉴 "여기에 녹화"가 녹화를 묶음 단계로 넣는다. 녹화 화면은 `components/Recorder.tsx` 하나를 새 플로우 화면과 편집기가 함께 쓴다. 창을 닫거나 단계 수가 넘치면 따로 플로우로 저장해 잃지 않는다.
- **앱을 열지 않고 실행**: 페이지가 `quick_sync`로 즐겨찾기와 최근 실행한 플로우(최대 10개)를 알려 준다. Windows는 트레이 "실행" 메뉴와 바탕 화면 바로 가기(`AutoFlow.exe --run <id>`), Android는 앱 바로 가기·홈 화면 고정·빠른 설정 타일. 어느 쪽도 직접 실행하지 않고 페이지에 `runRequest`만 보내며, 페이지가 실행 버튼과 똑같이 묻고 시작한다. 다른 프로그램이 같은 요청을 보낼 수 있기 때문이다. 질문이나 오류가 생기면 `window_show`로 창을 올린다.
- **일시 중단**(Windows 트레이): 단축키·제스처·예약·키 매핑을 모두 멈춘다. 전체 정지 키는 계속 된다. 다시 켜도 밀린 예약이 몰아서 실행되지 않고, 놓친 예약으로 기록하지도 않는다(`lib/suspended.ts`). 앱을 다시 켜면 풀린다.
- **녹화 단축키**(Windows, 설정): 어느 앱에서든 녹화를 시작하고 끝낸다. 키를 쓸 수 없으면 `triggers_sync`의 `failed`에 `record`로 온다.
- **화면에서 이미지 따오기**: `image_capture`. `ref`가 비어 있으면 저장하지 않고 그림만 준다. Android는 화면 전체를 받아 `CropDialog`에서 자르고, Windows는 두 모서리를 찍는다.
- **클립보드 되돌리기**(Windows, 기본 꺼짐): 복사와 붙여넣기를 쓰는 플로우가 끝나면 이전 내용을 되돌린다. 실행 중 사용자가 직접 복사했으면 그대로 둔다.
- **Android 세부**: 화면 방향이 만들 때와 다르면 시작 막대가 한 번 알린다. 화면을 돌려도 떠 있는 버튼이 겹치거나 사라지지 않는다. TalkBack으로 정지를 누를 수 있다.
- **사용 디테일**: Keyforge가 실제 적용 여부를 말한다. 편집기 위쪽 아이콘은 이름이 붙은 "더보기" 메뉴로 모았다. 표 바꾸기를 앞으로 옮겼다. 독일어·러시아어 휴대폰에서 권한 버튼이 잘리지 않는다. 화면마다 제목이 있다.
- **설치 안내**: 사이트와 웹 앱이 세 갈래(웹에서 바로, Windows 앱, Google Play 배너)만 크게 보여 주고 APK는 작은 링크다. 휴대폰에서는 Google Play가 맨 앞이다.
- **확인한 운영 기록**: PayPal 404 두 건(2026-12-22 09:04 KST)은 결제하지 않은 주문이 PayPal에서 지워진 뒤 우리가 상태를 물어 생긴 것으로 정상이다.
- **빠뜨렸던 것**: `apps/web/scripts/smoke.mjs`를 1.5.8 마지막 상태에서 돌리지 않아 주간 CI가 실패했다. 백업 창이 같은 플로우를 묻지 않게 바뀐 것을 시험이 몰랐다. 릴리스 전에 반드시 이 스모크를 돌린다.
- **남긴 것**: 소리 단계, 알림 글 사용(일회용 코드 위험), Android 녹화 화면 방향 교정, 라이브러리 태그·폴더 일괄 편집. 환불 표시, 결제 중 채널 키 변경, 메일 주소 변경, 계정 정지는 소유자 결정이 필요하다.
- **독립 검토에서 고친 것**: Windows 앱의 보안 정책(CSP)이 `data:` 주소의 `fetch`를 막아 "화면에서 따오기"가 항상 실패하던 것(`pngBlob`), "창 확인"을 켠 채 조건을 치면 글자와 띄어쓰기가 바뀌던 것, 계산 위치가 변수 이름 변경을 따르지 않던 것, 뒤로 가기에서 녹화가 저절로 시작되던 것. 화면 시험은 앱과 같은 CSP를 붙인 서버에서 돌려야 이런 결함이 보인다.
- **에뮬레이터에서 한 번 본 일**: 첫 브랜치 실행(52438724984)에서 "제한된 설정" 안내 창이 만들어졌지만 화면에 그려지지 않았다. 앱의 본 스레드는 응답했고, 이후 두 번(52440380660, 52442774748)은 9단계 모두 통과했다. 원인은 확인하지 못했다. 다시 나오면 `FAILED-ui.xml`과 화면 사진을 비교한다.
- **릴리스 기록**: PR 87 → 병합 9e5355e. Windows 실행 52442771954(서명·검증), Android 실행 52442774748(versionCode 74, 9/9 단계, 첫 화면 3.9초), R2 `latest.json` 1.6.0(파일 5개 해시 일치), Play 업로드 52444497899·심사 제출 52444681138(2026-12-29 12:55 KST).
