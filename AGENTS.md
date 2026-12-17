# sqlsourcing

SQLite 테이블의 행 변경을 기록하고 되돌린다. 0.x는 개인용이다.

- 문서는 한국어로 짧게 쓴다. 동작, 제약, 설계 이유를 적는다.
- API는 `src/index.ts`와 `src/types.ts`, 설계 근거는 `DESIGN.md`에서 확인한다.
- 코드를 바꾸면 `pnpm typecheck`, `pnpm test`, `pnpm test:bun`, `pnpm build`로 확인한다.
- `_moved-tests/`는 기본 테스트에 포함되지 않는다.
