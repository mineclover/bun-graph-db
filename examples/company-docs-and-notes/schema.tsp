// ============================================================================
// 사내 문서 관리 + 팀/개인 노트 쉬운 입문 스키마 (TypeSpec SSOT)
// 1) 기준(REFERENCE_MASTER): 부서 마스터, 노트 주제
// 2) 원자(ATOMIC): 개별 사내 문서 카드, 개별 메모 카드 (순서·폴더 비종속)
// 3) 편성(DOWNSTREAM_ARRANGEMENT): 신입 핸드북 / 감사 묶음 (원자 문서 재사용)
// 4) 원장(LEDGER): 사내 배포 확정 기록(Mod-36 체크디지트), 주간 노트 공유본
// ============================================================================

@doc("사내 문서 & 팀 노트 쉬운 실전 스키마")
namespace CompanyDocsAndNotes.V1;

// ----------------------------------------------------------------------------
// A. 사내 문서 관리 (Company Documents)
// ----------------------------------------------------------------------------

@doc("담당 부서 마스터 (기준 — 연도/프로젝트와 무관하게 계속 참조)")
@eavTable("doc_departments", "사내 문서 담당 부서 마스터")
@keyRule("DOC_DEPT", "REFERENCE_MASTER", "DEPT", "GLOBAL", 3, "NEVER", "GAP_ALLOWED", "NONE", "dept_code")
model DocDepartmentsTable {
  @doc("부서 고정 코드 (자동 채번 예: DEPT-001)")
  @columnRole("slug")
  @searchable
  @sortable
  dept_code: string;

  @doc("부서 이름 (예: 보안팀, 경영지원팀)")
  @searchable
  dept_name: string;

  @doc("담당자 연락 이메일")
  @format("email")
  owner_email: string;
}

@doc("사내 문서 (원자 — 핸드북 순서가 바뀌어도 번호/내용 불변)")
@eavTable("company_docs", "개별 사내 문서 (규정·계약서·매뉴얼·품의서)")
@keyRule("COMP_DOC", "ATOMIC", "DOC", "YEARLY", 4, "YEARLY", "GAP_ALLOWED", "NONE", "doc_code")
model CompanyDocsTable {
  @doc("문서 고유 번호 (자동 채번 예: DOC-2026-0001)")
  @columnRole("slug")
  @searchable
  @sortable
  doc_code: string;

  @doc("문서 종류")
  @columnRole("category")
  @facetable
  @filterable
  doc_type: "규정" | "계약서" | "매뉴얼" | "품의서";

  @doc("작성 상태")
  @columnRole("status")
  @facetable
  @filterable
  status: "초안" | "검토중" | "확정";

  @doc("판본 번호 (개정 시 +1)")
  @columnRole("metric")
  revision: int32 = 1;

  @doc("관리 부서")
  @columnRole("reference")
  @fk("doc_departments", "N:1", "restrict", "ownedBy")
  dept_id: string;
}

@doc("핸드북/문서 묶음 (편성 — 기존 원자 문서를 목적별로 묶어 순서만 배치)")
@eavTable("doc_handbooks", "대상별 사내 핸드북 · 문서 묶음")
@keyRule("DOC_HB", "DOWNSTREAM_ARRANGEMENT", "HB", "YEARLY", 3, "YEARLY", "GAP_ALLOWED", "NONE", "handbook_code")
model DocHandbooksTable {
  @doc("핸드북 묶음 코드 (자동 채번 예: HB-2026-001)")
  @columnRole("slug")
  @searchable
  handbook_code: string;

  @doc("대상 그룹")
  @columnRole("category")
  @facetable
  audience: "전사" | "신입" | "감사";

  @doc("편성 목적 메모")
  @columnRole("summary")
  purpose: string;
}

@doc("배포·보관 확정 기록 (원장 — 확정 후 수정 금지, 오타 검증 체크문자 포함)")
@eavTable("doc_distributions", "문서 배포 및 보관 확정 원장")
@keyRule("DOC_DIST", "LEDGER", "DIST", "YEARLY", 4, "YEARLY", "GAPLESS_STRICT", "MOD36", "dist_code")
model DocDistributionsTable {
  @doc("배포 원장 번호 (자동 채번 예: DIST-2026-0001-3)")
  @columnRole("slug")
  @searchable
  @sortable
  dist_code: string;

  @doc("배포된 확정 문서")
  @columnRole("reference")
  @fk("company_docs", "N:1", "restrict", "distributes")
  doc_id: string;

  @doc("배포 채널")
  @columnRole("category")
  @facetable
  channel: "사내포털" | "이메일" | "감사보관";

  @doc("배포 당시 동결 요약")
  @columnRole("summary")
  sealed_summary: string;
}

// ----------------------------------------------------------------------------
// B. 팀 / 개인 노트 (Team & Personal Notes)
// ----------------------------------------------------------------------------

@doc("노트 주제 (기준 — 여러 노트가 공통으로 참조하는 대분류)")
@eavTable("note_topics", "팀/개인 노트 주제 마스터")
@keyRule("NOTE_TOP", "REFERENCE_MASTER", "TOP", "GLOBAL", 3, "NEVER", "GAP_ALLOWED", "NONE", "topic_code")
model NoteTopicsTable {
  @doc("주제 고정 코드 (자동 채번 예: TOP-001)")
  @columnRole("slug")
  @searchable
  topic_code: string;

  @doc("주제명 (예: 백엔드 운영, 주간 회고)")
  @searchable
  topic_name: string;
}

@doc("원자 메모 카드 (원자 — 여러 주간지/목차에 재사용해도 고유 번호 불변)")
@eavTable("atomic_notes", "독립 원자 메모 카드")
@keyRule("ATOMIC_NOTE", "ATOMIC", "NOTE", "GLOBAL", 4, "NEVER", "GAP_ALLOWED", "NONE", "note_code")
model AtomicNotesTable {
  @doc("메모 고유 번호 (자동 채번 예: NOTE-0001)")
  @columnRole("slug")
  @searchable
  @sortable
  note_code: string;

  @doc("메모 성격")
  @columnRole("category")
  @facetable
  @filterable
  kind: "회의메모" | "아이디어" | "트러블슈팅" | "회고";

  @doc("연결된 주제")
  @columnRole("reference")
  @fk("note_topics", "N:1", "restrict", "belongsTo")
  topic_id: string;

  @doc("태그 (쉼표 구분)")
  @columnRole("tag")
  tags: string;
}

@doc("주간 공유본 / 다이제스트 (원장 — 특정 시점에 발행해 팀에 공유한 스냅샷)")
@eavTable("note_digests", "주간/월간 노트 공유 스냅샷")
@keyRule("NOTE_DIG", "LEDGER", "DIG", "YEARLY", 4, "YEARLY", "GAPLESS_STRICT", "NONE", "digest_code")
model NoteDigestsTable {
  @doc("공유본 발행 번호 (자동 채번 예: DIG-2026-0001)")
  @columnRole("slug")
  @searchable
  digest_code: string;

  @doc("대상 기간 (예: 2026-W49)")
  @columnRole("category")
  @facetable
  period: string;

  @doc("공유본 요약")
  @columnRole("summary")
  summary: string;
}
