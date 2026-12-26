# 将棋Web

ブラウザですぐに遊べる、[GPLv3ライセンス](https://qiita.com/ShigemoriMasato/items/7346eee65f1a47934a26)の将棋ゲームです。インストール不要で、初心者から有段者まで楽しめる本格的な対局環境を提供します。

公式サイト： **[https://shogi.yuki-lab.com/](https://shogi.yuki-lab.com/)**

## 利用状況

- 日本国内のWebサイトの人気順位で上位5,000に入っています（Google の公開データ「Chrome UX Report」2026年11月）。確認できた範囲では、この順位に入っている将棋の対局専用サイトは将棋Webだけです。[順位の一覧を見る](https://github.com/InternetHealthReport/crux-top-lists-country/blob/main/data/country/jp/202611.csv.gz)
- 月間約17万人、1日平均約1万5千人が遊んでいます（Google アナリティクス、2026年11月28日〜12月25日）

## 機能

- AI対戦モード：初心者でも遊びやすい「入門」から、有段者レベルの「伝説」まで幅広い難易度を用意しています。
- 将棋盤モード：1台のデバイスを使って、友人や家族と対局できます。
- オンライン対戦モード：全国の相手と自動で組み合わせる「だれかと対戦」と、招待URLで遊ぶ「友達対戦」があります
- 詰将棋モード：1〜13手詰の問題を毎日7問出題します
- 技図鑑：囲い・戦法・手筋を図解しています
- 将棋初心者向けのサポート：駒の動き方ガイド付き
- PWA対応

## 開発

```bash
npm ci
npm run build   # dist/ に配信物を生成
npm test
```

## コントリビューション

開発へのご参加、大歓迎です！機能追加のアイデアやバグ修正のプルリクエストをお待ちしています。

バグ報告や機能提案、遊んでみた感想などは [フリーゲーム夢現のレビュー欄](https://freegame-mugen.jp/browser/game_14262.html#reviewVote) へいただけると励みになります。

## ライセンス

本プロジェクトは [GPLv3ライセンス](https://qiita.com/ShigemoriMasato/items/7346eee65f1a47934a26) の下で公開されています。ご利用の際はライセンス条項に従ってください。

ただし、画像・音声などの第三者の素材は GPLv3 の対象外で、それぞれの権利者の条件に従います。

### クレジット

本アプリケーションの「AI対戦モード」における高難易度オプションの将棋AIには、以下の素晴らしいオープンソースプロジェクトを編集して利用させていただきました。

ベースにしたプロジェクト：
- [YaneuraOu](https://github.com/yaneurao/YaneuraOu) : Original Project
 - Forked : [mizar/YaneuraOu](https://github.com/mizar/YaneuraOu)
- SuishoPetite（2021年11月版）: 評価関数。作者は [たややん＠水匠](https://x.com/tayayan_ts)。mizar/YaneuraOu の WebAssembly 版に同梱されているものを使っています

その他、参考にしたプロジェクト：
- [usumerican/yaneuraou-suisho-petite](https://github.com/usumerican/yaneuraou-suisho-petite)

この YaneuraOu は「詰将棋モード」でも使っています。全手数の種局面を作る自己対局を GitHub Actions 上で回す用途で、配信するサイト側での使われ方は AI対戦モードと変わりません。

また「詰将棋モード」の問題は、以下の詰将棋専用エンジンで検証したうえで出題しています（GitHub Actions 上でのみ使用し、配信するサイトには含まれません）。

- [komori-n/KomoringHeights](https://github.com/komori-n/KomoringHeights) : やねうら王ベースの df-pn 詰将棋ソルバー（GPLv3）

そのため本プロジェクトも上記のライセンスを継承し、GPLv3ライセンスとしています。

低〜中難易度の将棋AI、および他の機能・UIは [Yuki Lab](https://yuki-lab.com/) の実装となります。
