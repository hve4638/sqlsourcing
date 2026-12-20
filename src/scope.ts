import type { Driver, Namespace } from './types';
import { HistoryError } from './types';
import { appText, stored } from './sql';

/** 빈 키는 기본 이력이다. 정수 1과 글 '1'을 구별한다. */
export function scopeKey(d: Driver, value: Namespace): string {
    if (typeof value === 'string' && stored(value) === value) return 't' + appText(d, value);
    if (typeof value === 'number' && Number.isSafeInteger(value)) return 'i' + value;
    if (typeof value === 'bigint' && BigInt.asIntN(64, value) === value) return 'i' + value;
    throw new HistoryError('네임스페이스는 문자열 또는 SQLite 정수여야 한다. 큰 정수는 bigint 로 넘긴다.');
}

/** 트리거에서 scopeKey 와 같은 키를 만든다. 글은 드라이버가 잘라 읽을 수 있어 DB 인코딩의 바이트로 비교한다. */
export function rowScope(expr: string): string {
    return `CASE typeof(${expr}) WHEN 'text' THEN 't' || hex(${expr}) WHEN 'integer' THEN 'i' || ${expr}
        ELSE RAISE(ABORT, '_h_: 네임스페이스 열 값은 글이나 정수여야 한다.') END`;
}
