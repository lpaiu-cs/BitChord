# BitChord for iOS (개인용 포크)

BitChord의 웹 플레이어(`web/app`)를 iPhone 앱으로 감싼 버전입니다. 안드로이드 앱(Kotlin)을 옮긴 것이 아니라, 데스크톱 앱(`web/desktop`, Electron)과 같은 방식으로 **웹 플레이어 + 확장 프로그램의 일**을 한 앱 안에서 돌립니다.

## 구조

| 조각 | 하는 일 |
|---|---|
| `BitChord/WebViewController.swift` | 앱 화면. 번들에 든 사이트를 `bitchord://app/`에서 WKWebView로 띄운다. 로그인 시트와 쿠키를 공유한다. |
| `BitChord/AppSchemeHandler.swift` | `bitchord://app/…` 응답. 사이트 파일을 내주고, `/__bc/net`은 네트워크 프록시로 넘긴다. |
| `BitChord/NetProxy.swift` | 페이지의 교차 출처 요청을 URLSession으로 대신 보낸다. CORS가 없고, 확장 프로그램의 declarativeNetRequest 규칙이 붙이던 Origin·Referer를 여기서 붙인다. |
| `web/ios-bridge/src/page.ts` | 페이지 세계에 주입. `window.bitchordIOS`를 세우고 fetch·XHR을 프록시로 돌린다. |
| `web/ios-bridge/src/bridge.ts`, `shim.ts` | 앱 전용 content world에 주입. 확장 프로그램의 요청 처리(`web/extension/lib/dispatch.ts`)를 그대로 돌리고, `browser.*` API를 네이티브(쿠키·저장소·로그인 시트)로 받친다. 페이지는 Firefox 확장·데스크톱 앱을 찾듯 window 메시지로 이걸 찾는다. |
| `BitChord/CookieJar.swift`, `KeyValueStore.swift`, `SheetBrowser.swift`, `NativeBridge.swift` | 위 shim의 네이티브 쪽: WKHTTPCookieStore, `storage.local` JSON 파일, 로그인·Discord용 시트(`tabs`/`scripting`). |
| `BitChord/NativeAudioPlayer.swift`, `NativeNowPlaying.swift` | 오디오 재생, 진행 시간, 이어폰·통화 처리와 잠금 화면 제어를 담당한다. |
| `BitChord/BackgroundHold.swift` | 백그라운드에서 곡이 끝난 뒤 다음 곡을 불러올 몇 초를 번다. |

웹 화면에서 곡을 선택하면 `engine.ts`가 YouTube의 HLS 목록에서 기본 언어의 오디오 전용 AAC 스트림을 찾습니다. 오디오 목록이 없으면 기존 AAC 파일을 사용합니다. 영상은 받지 않습니다. `nativeAudio.ts`가 선택한 주소를 iOS로 전달합니다. 각 로드마다 새 ID를 붙여, 곡을 바꾸거나 주소를 갱신한 뒤 이전 요청에서 도착한 이벤트를 무시합니다.

첫 화면이 뜨면 여유가 있을 때 앱에 포함된 재생 코드와 공통 YouTube 세션을 준비합니다. 복원한 대기열은 재생을 누를 때까지 그대로 두고, 이어 듣기는 저장한 위치로 이동한 뒤 시작합니다.

백그라운드에서는 iOS가 웹 페이지의 실행을 멈출 수 있습니다. iOS 앱에서는 곡을 처음 열 때부터 `AVPlayer`가 재생하고, 웹 화면이 다시 보이면 현재 위치와 재생 상태를 동기화합니다. 웹 프로세스만 종료된 경우에도 재생 중인 곡을 유지하고 저장한 대기열의 곡과 일치하면 재연결합니다. 이때 대기열이 복원될 때까지 잠금 화면의 이전·다음 곡 명령을 비활성화합니다. 이어폰 연결이 끊기면 일시정지하고, 곡을 준비하던 중이라도 스피커에서 자동으로 시작하지 않습니다. 통화 중 직접 멈춘 경우에는 자동 재개하지 않습니다.

곡 전환, 버퍼 소진과 오류 복구에 필요한 짧은 시간만 `BackgroundHold`로 요청합니다. 만료 직후에는 같은 구간에서 계속 요청하지 않습니다. 새 재생 주소 조회와 다음 곡 선택은 여전히 웹 화면의 대기열과 재생 엔진이 담당합니다.

재생 중에는 바로 다음 한 곡의 재생 정보와 오디오 전용 목록 주소를 준비합니다. 다음 곡의 음원 데이터는 미리 받지 않습니다. 셀룰러·개인용 핫스팟·저데이터 모드에서는 공통 세션과 오디오 목록 주소의 사전 요청을 생략하고 기존의 다음 곡 재생 정보 요청만 유지합니다. 네트워크나 계정이 바뀌면 미리 받은 주소는 폐기합니다.

## 되는 것 / 안 되는 것

- **됨:** 검색·앨범·아티스트·재생목록, 재생(VISIONOS 클라이언트의 HLS 오디오 또는 AAC 파일), 잠금 화면 컨트롤(MPRemoteCommandCenter, 이전/다음 곡), 가사, Google(YouTube Music)·Spotify 로그인, 저장한 곡은 AAC(`.m4a`)로 파일 앱 › 나의 iPhone › BitChord(AAC가 없는 곡은 저장하지 않고 알린다. 저장 결과는 파일마다 따로 확인하고, 1분 안에 답이 없으면 성공으로 표시하지 않는다).
- **iPhone 화면에 맞춘 것:** iPhone은 세로 고정(iPad는 모든 방향). 세로 화면 아래쪽 미니 플레이어(누르면 전체 화면 플레이어, 재생이 실패하면 그 이유를 표시, 메뉴를 열면 숨음), 곡 목록은 한 번 탭으로 재생, `⋯` 메뉴·가사 버튼은 항상 보임, 확대·길게 누르기 미리보기 없음, 위아래 띠 색은 앱 테마를 따름. 앱이 종료돼도 대기열 전체(셔플 전 순서 포함)와 재생 위치가 남아 일시정지 상태로 복원된다. 대기열은 바뀔 때, 위치는 재생 중 5초마다와 일시정지·앱 전환 때 저장한다.
- **iOS에서 끔:** 크로스페이드·Automix·볼륨/음소거·수면 타이머 페이드(iOS는 페이지가 볼륨을 바꾸지 못함, 볼륨은 측면 버튼으로. 수면 타이머는 끝나는 시각에 한 번만 깨어난다), YouTube Premium 오디오(Opus라 iOS에서 재생 불가), 뮤직비디오 화면(MSE 필요, 메뉴의 "Convert to Video"도 숨김), Addons(데스크톱 전용 기능), Listen Together(서버가 `bitchord://app` Origin의 WebSocket을 거절, 동기화 타이머도 돌지 않음), BotGuard(VISIONOS는 토큰을 쓰지 않음).
- **아직 안 됨:** "지금 듣는 중" 카운트(서버에 iOS 플랫폼이 없음).
- **네트워크가 끊기면:** 재생 중 Wi-Fi↔셀룰러 전환이나 오래 멈춘 뒤 재개로 스트림이 실패하면, 같은 클라이언트에서 새 주소를 받아 같은 위치부터 다시 튼다. 한 번의 복구에서 새 주소 요청을 4번까지(0·1.5·4·8초 쉬고, 매번 오프라인이면 연결을 최대 30초 기다림) 하고, 이런 복구는 2분에 3번까지. 그사이 다른 곡으로 넘어가면 복구는 조용히 그만둔다. 미리 받아 둔 다음 곡 주소는 망이 바뀌면 버리고, 그래도 실패하면 새로 받는다. 재생 정보와 재생 시작에 각각 15초 제한을 둡니다. 버퍼링이나 탐색 중 12초 동안 재생 위치가 멈춘 경우에도 복구합니다. 일시정지하거나 곡을 바꾸면 대기 중인 복구 타이머를 해제합니다. HLS 목록 요청이 HTTP 401·403·429로 거절되면 그 요청을 중단하고 안내합니다.
- **계정 보호:** 앱의 로그인 쿠키는 확장 로직이 도는 브리지 world만 쓸 수 있다. 네이티브 프록시는 실행마다 만든 키가 있는 요청에만 쿠키를 붙이고, 페이지 world의 요청은 쿠키 없이, 이 기기·로컬 네트워크로는 보내지 않는다(리다이렉트의 매 단계도 같은 규칙. 로그인된 요청은 단계마다 그 주소의 쿠키를 다시 붙인다). 로그인 시트는 Discord 페이지에서만 스크립트를 실행한다. Discord 토큰은 백업에서 제외되고, 저장에 실패하면 성공으로 보고하지 않는다.
- **Discord에는 iPhone의 Safari로 보인다:** 로그인 시트, 앱의 웹뷰(게이트웨이 WebSocket), 접속 때 보내는 클라이언트 정보(`IDENTIFY`, `X-Super-Properties`), REST 요청이 모두 이 기기의 Safari와 같은 User-Agent를 쓴다(`SheetBrowser.safariApplicationName`, `web/ios-bridge/src/shim.ts`). WebSocket의 Origin만 `bitchord://app`이다(원본 브라우저 확장도 확장 주소로 연결한다). 사용자 토큰으로 접속하는 방식이라 Discord 약관에 어긋나고, 계정 제재 위험은 원본과 같다.
- **검색 지연과 재시도** · iOS의 공개 곡·재생목록 검색은 계정 연결을 기다리지 않습니다. 검색 요청은 12초, 자동완성은 4초까지 기다립니다. 오류가 나거나 곡이 없으면 검색어를 그대로 다시 제출하거나 *Try Again*을 누르세요. 일시적인 연결 문제는 네트워크 복구나 앱 복귀 때 재조회합니다. YouTube의 확인 요청은 화면의 안내를 따라야 합니다.
- **검색과 추천**은 iOS에서 일반 YouTube를 사용합니다. 상단 돋보기에서 곡과 재생목록을 검색하고, 곡의 `⋯` 메뉴에서 *Related songs*로 연관곡을 먼저 보거나 *Start radio*로 바로 이어 들을 수 있습니다. *AutoPlay*가 켜져 있으면 대기열 뒤에 비슷한 곡을 채웁니다. 홈과 *New*에는 YouTube의 편집 재생목록과 공개 재생목록이 함께 나옵니다. *Made for You*에는 이 기기에서 최근에 들은 곡을 바탕으로 만든 믹스가 나옵니다.
- **곡의 버전**은 공식 음원, 뮤직비디오, 가사 영상, 공연 녹화 등이 섞입니다. iOS에서는 오디오만 재생합니다. Spotify 가져오기는 곡명·가수·길이를 비교해 일반 YouTube 영상을 찾고, 맞는 후보가 없으면 그 곡을 건너뜁니다. 아티스트와 앨범 검색, 보관함 편집, Spotify에서 가져온 곡을 비공개 재생목록으로 저장하는 기능은 여전히 YouTube Music을 사용하므로 지역·계정에 따라 제한될 수 있습니다.
- **기기 기록**은 로그인 없이도 사용합니다. 업데이트 후 재생한 최근 200곡은 *Recently Played*에서, 직접 검색한 최근 12개 검색어는 검색창을 비우면 볼 수 있습니다. 같은 곡이나 검색어는 맨 위에 한 번만 나옵니다. 게스트와 각 YouTube 계정·채널의 기록은 분리됩니다. 프로필을 확인하는 동안이나 확인에 실패했을 때는 기기 기록을 읽거나 저장하지 않습니다. 두 목록은 각각 비울 수 있고, 곡 하나는 `⋯`에서 지울 수 있습니다. *Settings › Account & Integrations › Keep history on this device*를 끄면 새로 저장하지 않습니다.
- **계정 기록**은 로그인 후 *Recently Played › YouTube*를 열 때 불러옵니다. 음악 외의 시청 영상도 포함될 수 있습니다. 기기 기록의 저장·삭제와 YouTube로 재생 정보를 보내는 기존 설정(*Share Listening Activity to YouTube*)은 별개입니다.
- **앨범에서 빠진 곡**은 해당 앨범의 공식 YouTube 공개 재생목록을 확인해 같은 영상 ID가 있는 곡만 보충합니다. 앨범에 표시된 곡명과 트랙 번호, 재생 시간을 유지합니다. 공개 목록에서도 이용할 수 없는 곡은 추가하지 않습니다.
- **탐색 중 돌아가기** 버튼은 상단에 있습니다. 누르면 이전 화면으로 돌아갑니다. 다른 화면에서 돋보기를 누르면 마지막 검색어와 분류, 목록 위치로 돌아오고 검색 화면에서 다시 누르면 검색어 전체를 선택합니다. 검색창의 ×는 입력을 비웁니다. 최근 검색어의 *Clear*는 확인 후 기기 검색 기록을 지웁니다.
- **재생 위치와 재시도**는 미니 플레이어를 눌러 확인합니다. 재생 막대는 iOS가 AAC 파일 길이를 실제보다 길게 보고해도 YouTube가 제공한 곡 길이 안에서 이동합니다. 실패하면 전체 재생 화면에서 안내를 읽고 원형 화살표로 다시 시도할 수 있습니다. YouTube가 본인 확인을 요청하면 확인 절차를 마친 뒤 다시 시도하세요. 이때 앱은 자동 재시도를 멈추고 같은 곡을 바로 다시 요청할 수 있게 합니다.
- **확인한 범위:** CI의 시뮬레이터 테스트(`BitChordTests`)가 실제 WKWebView에서 페이지 로드, 보안 컨텍스트(`crypto.subtle`), 브리지(content world 간 메시지, 쿠키·저장소), 프록시(POST 본문 포함), InnerTube, 다운로드 파일명과 로컬 주소 판정까지 통과합니다. 재생 테스트는 YouTube가 GitHub 서버 주소를 "Sign in to confirm you're not a bot"으로 막으면 건너뛰고(그 외의 거절은 실패로 친다), 그 외에는 iOS에서 오디오 전용 HLS나 AAC 파일이 재생됐는지 확인합니다.
- 실기기에서는 긴 곡을 듣다가 다른 앱으로 전환하거나 화면을 잠근 뒤 여러 분 동안 재생이 이어지는지 확인합니다. 잠금 화면에서 일시정지했을 때는 곡이 저절로 재개되지 않아야 합니다. 다음 곡 전환, 전화·Siri 뒤 재개, 네트워크 전환 중 버퍼링 복구, AAC 파일의 재생 시간, Google·Spotify 로그인도 별도 확인이 필요합니다.

## 설치 — Mac + Xcode (권장)

필요한 것: Xcode, Node 22 이상, Apple ID(무료 계정이면 7일마다 다시 설치, 유료 개발자 계정이면 1년).

1. 이 저장소를 받는다(기본 브랜치가 `ios`다):
   ```bash
   git clone https://github.com/lpaiu-cs/BitChord.git
   cd BitChord
   ```
2. 웹 빌드를 앱에 넣을 자리(`ios/BitChord/Web`)에 만든다. pnpm이 없으면 npx로 받아 쓴다:
   ```bash
   ios/scripts/build-web.sh
   ```
3. `ios/BitChord.xcodeproj`를 Xcode로 연다.
4. BitChord 타깃 › **Signing & Capabilities** › Team에서 본인 Apple ID 팀을 고른다. 번들 ID(`io.github.lpaiu-cs.bitchord`)가 이미 쓰였다고 나오면 아무 고유한 값으로 바꾼다.
5. iPhone을 연결하고 실행(⌘R). 처음이면 iPhone에서 **설정 › 개인정보 보호 및 보안 › 개발자 모드**를 켜고, **설정 › 일반 › VPN 및 기기 관리**에서 개발자 앱을 신뢰한다.

웹 쪽(`web/`)을 바꿨으면 2번을 다시 돌린 뒤 빌드한다. `project.yml`을 바꿨으면 `ios/`에서 `xcodegen`으로 프로젝트를 다시 만든다(`brew install xcodegen`).

## 설치 — Windows에서 (Mac 없이)

GitHub Actions의 **iOS** 워크플로가 서명하지 않은 `.ipa`를 만든다.

1. 저장소의 Actions › iOS › 최근 실행 › Artifacts에서 `BitChord-unsigned-ipa`를 받는다.
2. [Sideloadly](https://sideloadly.io/)로 iPhone에 설치한다(Apple ID로 서명). 무료 계정은 7일마다 다시 설치해야 한다.

## 디버깅

Mac의 Safari › 개발자용 메뉴 › (iPhone 이름) › BitChord로 페이지의 콘솔·네트워크를 볼 수 있다(`isInspectable`). 실기기 디버깅을 위해 릴리스 빌드에서도 일부러 켜 둔다. iPhone에서 **설정 › 앱 › Safari › 고급 › 웹 속성(Web Inspector)**을 켜고, 잠금을 푼 iPhone을 신뢰한 Mac에 연결해야 보인다. 그런 Mac에서는 앱의 쿠키와 Discord 토큰도 읽을 수 있다. 비밀번호를 입력하는 로그인 시트는 디버그 빌드에서만 보인다. 곡 로그와 테스트 곡 목록은 `/debug` 페이지에 있다. 메뉴에는 없으니 그 인스펙터 콘솔에서 `location.href = '/debug'`로 연다.

## 원본 따라가기

원본을 합치는 순서는 [저장소 README](../README.md#원본-따라가기)에 있다. `ios` 브랜치에 직접 올리지 않고 PR로 합친다.

iOS 쪽 변경은 `ios/`, `web/ios-bridge/`, 그리고 `web/app`의 몇 곳(`config.ios`로 갈리는 부분)에만 있다.
