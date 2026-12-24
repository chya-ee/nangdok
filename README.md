# 낭독

논문을 소리 내어 읽어 주는 웹앱(PWA)입니다. 윈도우 PC와 아이폰에서 앱처럼 설치해 쓸 수 있습니다.

> 이 앱은 naisdw 님이 만든 논문 낭독 앱 「글숨(Geulsum)」에서 아이디어를 얻어 만들었습니다.
> 글숨: https://daewonnoh.github.io/geulsum/

- 파일: DOCX · HWPX · PDF(글자가 있는 PDF) · TXT, 붙여넣기
- 건너뛰기: 수식, 용어 기호(가변자본 v), 괄호 인용, 한자·영어 병기, URL·DOI, 각주 번호, 숫자만 있는 줄, 각주·표(선택)
- 음성: Supertonic 3 또는 풀잎TTS(기기 안에서 합성, 오프라인), 예비로 기기 기본 음성
- 한국어와 영어 구간을 나눠 각 언어로 읽기
- 읽는 문장 강조, 문장을 누르면 그 자리부터 읽기, 재생 속도, 이어 듣기, 잠금 화면 조작
- 각주 4가지: 건너뛰기 / 바로 이어서 / 문단 끝에 / 누를 때만
- 논문 부속 정보(투고일, 키워드, 서지·저자 정보, 참고문헌 이후) 건너뛰기
- 형광펜 네 가지 색(길게 누르기·두 번 누르기·H·1~4), 글·음성 메모(M), 노트를 Markdown으로 내보내기
- 넓은 화면: 목차·서재·노트 | 본문 | 원본 나란히 보기, 진행 막대, 문장 단위 이동(Shift+←→)
- 인용 복사(C), 문장·문단 반복(R), 본문 검색(F), 형광펜만 이어 듣기, 문단 요약, 재생 속도 0.8~3배
- 백업·다른 기기로 옮기기: 문서·형광펜·메모·읽던 위치를 ZIP 하나로
- 원본 보기: PDF(여백 자르기), DOCX
- 문장 음성을 MP3(48·32kbps 선택)로 저장하고, 만들어 둔 문장을 한 파일로 이어 재생 → 아이폰에서 다른 앱을 써도 계속 들림
- 전체 음성 미리 만들기, MP3로 내보내기
- 전화·다른 앱 소리로 멈추면 상태 표시, 새 버전 알림과 앱 안 업데이트

## 파일 구성

| 파일 | 역할 |
|---|---|
| index.html, style.css | 화면 |
| app.js | 서재, 읽기 화면, 재생 |
| parsers.js | DOCX · HWPX · PDF 읽기 |
| textproc.js | 건너뛰기 규칙, 문장 나누기, 한영 구분 |
| engine.js | Supertonic 3 합성 절차 |
| tts-worker.js | 모델 내려받기·보관·합성(별도 스레드) |
| summarize.js | 문단 요약 |
| backup.js | 백업 만들기·불러오기 |
| mathskip.js | 수식·용어 기호 찾기 |
| pulip-worker.js, pulip-g2p.js | 풀잎TTS 합성, 한국어 발음 변환(PulipTTS 원본) |
| english.js, eng2ko.js, names.js, data/eng-ko.txt | 풀잎용 영어 → 한글 발음, 학자 이름·개념어 |
| store.js | 문서·음성 보관(IndexedDB) |
| sw.js, manifest.webmanifest, icons/ | 설치·오프라인 |

## 음성 모델

### 풀잎TTS

[풀잎TTS(PulipTTS)](https://github.com/heavyrain39/PulipTTS) v1.0.0, 만든이 heavyrain39, Apache-2.0. 모델 파일과 `pulip-g2p.js`를 고치지 않고 담았습니다. 라이선스와 고지는 `models/`에 있습니다. 캐릭터 그림은 담지 않았습니다.

`data/eng-ko.txt`는 [CMUdict](http://www.speech.cs.cmu.edu/cgi-bin/cmudict)(Carnegie Mellon University)의 발음을 한글로 바꾸고 풀잎TTS의 외래어 표기를 더한 것입니다. 라이선스는 `data/CMUdict-LICENSE.txt`에 있습니다.

### Supertonic 3

처음 한 번 설정에서 "음성 모델 받기"를 누르면 약 190MB를 받아 기기에 보관합니다.
받는 곳은 두 군데이며, 첫 번째가 안 되면 두 번째로 자동 전환합니다.

1. npm 미러 `@3sln/donki-lle-voice-multi@0.1.1` (sherpa-onnx가 변환한 Supertonic 3, jsDelivr)
2. Hugging Face `supertone-oss-archive/supertonic-3` (원본 보관본)

모델 라이선스: OpenRAIL-M (Supertone Inc.). 합성 예제 코드 원본: MIT.
