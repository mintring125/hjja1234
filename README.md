# 황지중앙초등학교 학부모 상담 예약 시스템

## 학급 구성
- 1~2학년: 각 1개반 (총 2개)
- 3~6학년: 각 2개반 (총 8개)
- 전체: 10개 학급

## 상담 일정
- 기간: 2026년 3월 30일(월) ~ 4월 3일(금)
- 시간: 14:30 ~ 16:40 (6개 시간대)

## 데이터베이스
- JSON 파일 기반 (bookings.json, 자동 생성)
- 별도 설치 없음 — Node.js 기본 모듈만 사용
- 원자적 쓰기 + 뮤텍스로 동시 예약 충돌 방지
- 백업: bookings.json 파일을 복사하면 됨

## 실행 방법
1. Node.js 18+ 설치
2. `npm install`
3. `npm start`
4. http://localhost:3000 접속

## 외부 공개 (학부모 문자 발송용)

### ngrok (즉시 임시 공개)
```
ngrok http 3000
```
생성된 https:// 주소를 학부모에게 문자로 전송

### Cloudflare 고정도메인 배포
- `trycloudflare.com` 주소는 재시작할 때마다 바뀌므로 문자 발송용 고정 주소로 쓰면 안 됨
- Cloudflare에서 Named Tunnel을 만든 뒤 고정 호스트명 예: `consult.example.com` 을 연결
- `ops/cloudflare-tunnel.env.example`을 복사해 실제 값으로 수정한 뒤 PowerShell에서 불러오기
- 이후 `ops/start_public.ps1` 실행 시 quick tunnel 대신 고정 호스트명으로 배포됨

예시:
```powershell
. .\ops\cloudflare-tunnel.env.ps1
powershell -ExecutionPolicy Bypass -File .\ops\start_public.ps1
```

필요 값:
- `CLOUDFLARE_TUNNEL_ID`: Cloudflare Tunnel UUID
- `CLOUDFLARE_TUNNEL_NAME`: Tunnel 이름
- `CLOUDFLARE_TUNNEL_HOSTNAME`: 외부 공개 도메인 예: `consult.example.com`
- `CLOUDFLARE_TUNNEL_CREDENTIALS_FILE`: Cloudflare가 내려준 credentials json 경로

### Railway 영구 배포
가장 유지보수가 간편한 운영 방식입니다. PC를 켜둘 필요가 없고, URL도 고정해서 쓸 수 있습니다.

1. GitHub에 이 폴더 업로드
2. railway.app에서 `Deploy from GitHub`로 연결
3. Railway 서비스에 Volume 추가 후 마운트 경로를 `/data` 로 설정
4. 환경변수 설정
   - `ADMIN_PASSWORD`: 관리자 비밀번호
   - `ADMIN_DELETE_KEY`: 관리자 취소 마스터키
   - `CLASS_ACCESS_SECRET`: 학급 입장 토큰 서명용 긴 문자열
   - `DB_FILE`: `/data/bookings.json`
5. 배포 후 `/health` 가 `{"ok":true}` 를 반환하는지 확인
6. 생성된 Railway 도메인 또는 연결한 커스텀 도메인을 학부모에게 안내

메모:
- `DB_FILE=/data/bookings.json` 으로 설정하면 재배포 후에도 예약 데이터가 유지됩니다.
- 관리자 비밀번호 기본값은 반드시 바꾸세요.
- 커스텀 도메인을 붙이면 문자 발송용 주소를 계속 고정할 수 있습니다.

## 관리자 페이지
- 주소: http://localhost:3000/admin.html
- 기본 비밀번호: 202611
- ADMIN_PASSWORD 환경변수로 변경 가능
- 외부 공개 전 반드시 `ADMIN_PASSWORD`를 강한 값으로 변경 권장

## 운영 권장값
- 로컬 실행: `npm start`
- Railway 헬스체크: `/health`
- Railway 데이터 파일: `DB_FILE=/data/bookings.json`

## 주요 기능
- 10개 학급 독립 예약 관리
- 학급별 학생명단 매칭 후 예약 (학생 이름 자동 입력)
- 실시간 예약 현황 (SSE)
- 예약 충돌 자동 방지 (DB UNIQUE 제약)
- 학생 이름 마스킹 (홍길동 -> 홍○○)
- 학생과의 관계 입력
- 상담 유형 선택: 새학년 학교 적응 / 교우관계 / 학업문제 / 기타(직접 입력)
- 예약 취소 (학생명 + 비밀번호)
- 날짜/시간/학급 입력값 서버 검증
- 민감 API 요청 제한(간단한 속도 제한)
- 기본 보안 헤더 적용(X-Content-Type-Options, X-Frame-Options, Referrer-Policy)


