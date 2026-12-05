---
note_code: NOTE-0001
topic_code: TOP-001
topic: 백엔드 운영
kind: 트러블슈팅
digest_code: DIG-2026-0001
tags:
  - sqlite
  - wal
  - latency
---

# NOTE-0001 · SQLite WAL 체크포인트 지연 원인 및 대응

## 1. 증상 (Symptom)
- 읽기 요청이 몰리는 시간대에 `*-wal` 파일 크기가 계속 커지고, 쓰기 응답 지연(p95 latency)이 간헐적으로 상승합니다.
- 자동 `PASSIVE` 체크포인트가 수행되어도 WAL 프레임이 주 데이터베이스 파일로 회수되지 않습니다.

## 2. 원인 (Root Cause)
- 오래 열려 있는 읽기 트랜잭션(예: 대량 export 또는 종료되지 않은 스트리밍 쿼리)이 WAL의 이전 스냅샷 시점을 붙잡고 있으면, 그 이후 기록된 변경분까지 checkpoint end mark가 전진하지 못합니다.
- 별도 연결에서 `busy_timeout`이 짧거나 `0`으로 설정된 경우, 동시 쓰기 경합 시 즉시 `SQLITE_BUSY`가 발생하거나 체크포인트가 보류됩니다.

## 3. 점검 커맨드 (Verification)
```sql
PRAGMA journal_mode;
PRAGMA wal_checkpoint(PASSIVE);
```
- 반환 컬럼 `(busy, log, checkpointed)` 중 `checkpointed < log` 상태가 지속되면 장기 읽기 트랜잭션 여부를 우선 확인합니다.

## 4. 조치 체크리스트 (Action Checklist)
- [ ] 연결 초기화 시 `PRAGMA busy_timeout = 5000;` 적용
- [ ] 조회성 배치·내보내기 쿼리는 짧게 나누어 스냅샷 점유 시간 최소화
- [ ] `PRAGMA journal_size_limit = 67108864;` (64MB) 설정으로 체크포인트 이후 WAL 트렁케이션 유도
- [ ] 야간 유휴 시간대에 필요 시 `PRAGMA wal_checkpoint(TRUNCATE);` 1회 점검
