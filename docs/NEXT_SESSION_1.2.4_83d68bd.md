# 새 세션 이어서 하기 — AutoFlow 1.2.4 릴리스 (작성 2026-12-02 KST, 커밋 83d68bd)

새 Claude Code 세션을 **저장소 projectteamforyou/autoflow** 로 시작한 뒤 아래를 그대로 붙여넣으세요.

---
브랜치 `claude/charming-bell-7loc6o`(커밋 83d68bd)에 1.2.4 작업이 push되어 있어. docs/HANDOFF.md 7-14를 읽고:
1. main 대상 PR 만들고 CI 녹색이면 squash 병합
2. Actions **windows** 실행: version `1.2.4`(러너 라벨 없음)
3. Actions **Android build** 실행: version `1.2.4`, track `none` (Android 코드는 변경 없음 — R2 latest.json에 APK를 유지하려고 APK만 릴리스에 첨부)
4. 둘 다 성공하면 `env -u GITHUB_TOKEN NODE_USE_ENV_PROXY=1 node scripts/release/publish-r2.mjs v1.2.4 --from-public --published-at <android release-apk 완료 시각>` (먼저 --dry-run)
5. latest.json 1.2.4·고정 주소 5개 체크섬, 사이트 /ko/changelog 1.2.4 확인 → HANDOFF 7-14에 릴리스 줄 추가(문서 PR 병합) → 한글로 보고
---
