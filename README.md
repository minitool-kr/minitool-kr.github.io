# 미니툴 — 매일 쓰는 무료 생활 계산기 4종

설치도 회원가입도 없이 브라우저에서 바로 쓰는 한국어 생활 계산기 모음입니다.
모든 계산은 서버가 아니라 이용자의 브라우저 안에서만 이뤄집니다.

**사이트:** https://hyungwonpark838383831983-coder.github.io/

## 도구

| 도구 | 주소 | 설명 |
| --- | --- | --- |
| 대출 갚을까, 투자할까? | [/loan/](https://hyungwonpark838383831983-coder.github.io/loan/) | 여윳돈으로 대출 상환 vs 예적금·투자 비교 (세금·중도상환수수료 반영) |
| N빵 정산기 | [/nbbang/](https://hyungwonpark838383831983-coder.github.io/nbbang/) | 모임·여행 비용 자동 정산 + 카톡 붙여넣기용 영수증 |
| 점심 커피값 내기 | [/coffee/](https://hyungwonpark838383831983-coder.github.io/coffee/) | 룰렛·사다리·폭탄으로 커피 대장 뽑기 |
| 연말정산 카드 황금비율 | [/tax/](https://hyungwonpark838383831983-coder.github.io/tax/) | 신용 15%·체크 30% 소득공제 25% 문턱·한도 계산 + 12월 시뮬레이션 |

## 구성

- `index.html` — 랜딩 페이지
- `loan/`, `nbbang/`, `coffee/`, `tax/` — 각 도구 (단일 HTML, 외부 라이브러리 없음)
- `privacy.html` — 개인정보·광고 안내
- `404.html`, `robots.txt`, `sitemap.xml` — 검색엔진·오류 페이지 대응
- `.nojekyll` — GitHub Pages의 Jekyll 처리를 건너뛰기

## 배포

GitHub Pages, `main` 브랜치 루트에서 게시합니다. 파일을 수정해 `main`에 push하면 자동으로 반영됩니다.

## 문의

버그 제보나 추가했으면 하는 계산기는 [Issues](../../issues)에 남겨 주세요.
