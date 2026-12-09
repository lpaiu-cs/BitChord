<div align="center">

<img src="ios/BitChord/Assets.xcassets/AppIcon.appiconset/AppIcon.png" alt="BitChord for iOS app icon" width="128" />

# BitChord for iOS

[BitChord](https://github.com/kushagrasinghx/BitChord)(YouTube Music 클라이언트)를 iPhone에서 쓰기 위한 개인용 포크

*A personal iPhone build of BitChord: its web player in a WKWebView, with the browser extension's work done by the app.*

[![iOS](https://github.com/lpaiu-cs/BitChord/actions/workflows/ios.yml/badge.svg?branch=ios)](https://github.com/lpaiu-cs/BitChord/actions/workflows/ios.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

</div>

> [!IMPORTANT]
> 공식 BitChord 배포판이 아닙니다. 원본 프로젝트, YouTube, Google과 관계없는 개인용 빌드이며, App Store 없이 자기 기기에 직접 설치(사이드로드)해서 씁니다.

## 무엇인가

원본 BitChord는 Android 앱과 웹 플레이어(브라우저 확장, 데스크톱 앱 포함)를 냅니다. iOS 앱은 없습니다. 이 포크는 웹 플레이어를 iPhone 앱으로 감쌉니다.

- **화면:** 원본 웹 플레이어(`web/app`)를 WKWebView에 그대로 담고, iPhone에 맞는 부분만 더했습니다. 세로 화면의 미니 플레이어, 터치 조작, 확대 막기 등입니다.
- **확장 프로그램의 일:** YouTube·Spotify·Discord 요청, 쿠키, 저장소처럼 브라우저 확장이 하던 일을 앱 안의 브리지(`web/ios-bridge`)와 Swift 코드(`ios/`)가 대신합니다. 로그인 쿠키는 앱의 브리지만 쓸 수 있습니다.
- **재생:** iOS WebKit에는 Media Source Extensions가 없어서, YouTube의 AAC 파일을 `<audio>`로 바로 재생합니다. 잠금 화면 컨트롤과 백그라운드 재생이 됩니다.

설계, 되는 것과 안 되는 것, 실기기에서 아직 확인하지 못한 것은 [ios/README.md](ios/README.md)에 있습니다.

## 설치

- **Mac 없이 (Windows):** [Actions › iOS](https://github.com/lpaiu-cs/BitChord/actions/workflows/ios.yml)의 최근 성공한 실행에서 `BitChord-unsigned-ipa`를 받아 [Sideloadly](https://sideloadly.io/)로 설치합니다. 무료 Apple ID면 7일마다 다시 설치해야 합니다.
- **Mac + Xcode:** `ios/scripts/build-web.sh`로 웹 빌드를 만들고, `ios/BitChord.xcodeproj`를 열어 서명한 뒤 실행합니다.

자세한 순서는 [ios/README.md](ios/README.md#설치--mac--xcode-권장)에 있습니다.

## 저장소 구성

| 브랜치 | 용도 |
|---|---|
| `ios` (기본) | iOS 앱. 변경은 이 브랜치로 PR을 엽니다. |
| `main` | 원본 BitChord를 그대로 따라가는 브랜치. 직접 고치지 않습니다. |

| 위치 | 내용 |
|---|---|
| `ios/` | Swift 앱 셸, XcodeGen 설정(`project.yml`)과 생성된 Xcode 프로젝트, 시뮬레이터 테스트, 빌드 스크립트 |
| `web/ios-bridge/` | 웹뷰에 주입하는 스크립트: 네이티브 프록시로 가는 네트워크 경로, 확장 프로그램 API(`browser.*`) 대체 |
| `web/app/` | 원본 웹 플레이어. iOS에서 달라지는 곳은 `config.ios`로 갈립니다. |
| 그 밖 | 원본 그대로입니다(Android, TV, 데스크톱, 확장, 백엔드). 이 저장소에서는 빌드하지 않습니다. |

CI는 두 가지입니다. **iOS**는 웹 빌드, 서명 안 된 IPA, 시뮬레이터 스모크 테스트를 돌리고, **Web**은 웹 패키지 전체의 typecheck·test·build를 돌립니다. 원본의 Android·TV·데스크톱·배포·기여자 워크플로는 이 저장소의 Actions 설정에서 꺼 두었습니다(파일은 원본과 맞추려고 그대로 둡니다).

## 원본 따라가기

```bash
git remote add upstream https://github.com/kushagrasinghx/BitChord.git   # 처음 한 번
git fetch upstream
git push origin upstream/main:main            # main을 원본에 맞춘다
git switch -c sync-upstream origin/ios
git merge upstream/main                       # README.md가 충돌하면 이 파일 쪽을 남긴다
ios/scripts/build-web.sh                      # 확인용 로컬 빌드
git push -u origin sync-upstream              # 그다음 ios로 PR
```

iOS 쪽 변경은 `ios/`, `web/ios-bridge/`, 그리고 `web/app`의 `config.ios` 분기와 iOS 전용 파일 몇 개에만 있습니다.

## 라이선스와 출처

- 원본: [kushagrasinghx/BitChord](https://github.com/kushagrasinghx/BitChord), GPL-3.0. 기능 설명, Android 릴리스, 기여자, 후원은 원본 저장소에 있습니다.
- 이 포크도 GPL-3.0입니다([LICENSE](LICENSE)).
