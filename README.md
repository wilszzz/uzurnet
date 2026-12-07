<div align="center">
  <img src="docs/images/logo.png" width="128" height="128" alt="UzurNet Logo" />
  <h1>UzurNet</h1>
  <p><strong>Современный, быстрый и элегантный прокси-клиент для Windows 10/11 и macOS</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=flat-square&logo=windows11&logoColor=white" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20M1--M4%20%7C%20Intel-000000?style=flat-square&logo=apple&logoColor=white" alt="macOS" />
    <img src="https://img.shields.io/badge/Core-Mihomo-10B981?style=flat-square" alt="Mihomo Core" />
    <img src="https://img.shields.io/badge/UI-Fluent%20Acrylic%20%26%20macOS%20Vibrancy-06B6D4?style=flat-square" alt="Fluent & Vibrancy UI" />
    <a href="https://github.com/wilszzz/uzurnet/releases"><img src="https://img.shields.io/github/v/release/wilszzz/uzurnet?style=flat-square&color=emerald&label=Version" alt="Version" /></a>
    <img src="https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square" alt="License" />
  </p>
</div>

---

## 🌟 Особенности

- 💎 **Нативный интерфейс для каждой ОС**: Акриловый Fluent Design с поддержкой Mica на Windows 10/11 и нативный `under-window` Vibrancy со встроенными traffic-lights на macOS.
- ⚡ **Smart Mesh Network**: Умное автоматическое переключение на сервер с наилучшим пингом без «пинг-понга» (EMA-сглаживание задержки + гистерезис).
- 🛡️ **Аварийный Watchdog**: Непрерывный мониторинг активного узла с автоматическим переходом на резервный сервер при таймауте и сбросом зависших TCP-сессий.
- 🚀 **HTTP Keep-Alive туннель**: Постоянное быстрое соединение с ядром **Mihomo Core** без накладных расходов на открытие сокетов.
- 🎯 **TUN & System Proxy**: Полноценный TUN-режим с поддержкой Fake-IP, перехватом DNS и нулевыми утечками трафика.
- 🔓 **Встроенный обход DPI и TG WS Proxy**: **Zapret** на Windows, **SpoofDPI** на macOS и встроенный локальный **TG WS Proxy** для стабильной работы Telegram.
- 📊 **Рейтинг стабильности узлов**: Динамический скоринг надёжности и аптайма для каждого сервера прямо на карточке.
- 🌐 **Широкая поддержка протоколов**: VLESS, Hysteria 2, Shadowsocks, VMess, Trojan, TUIC и WireGuard.

---

## 📥 Установка

Актуальные сборки доступны на странице [Releases](https://github.com/wilszzz/uzurnet/releases):

### Windows 10/11
- **Установщик (Setup)**: `UzurNet_x64-setup.exe` (автоматическая установка, создание ярлыков, интеграция в систему).
- **Портативная версия (Portable)**: `UzurNet_x64-portable.7z` (не требует установки, все данные хранятся рядом с программой).

### macOS (MacBook Air / MacBook Pro)
- **Apple Silicon (M1 / M2 / M3 / M4)**:
  - `UzurNet_arm64.dmg` — образ диска (откройте и перетащите `UzurNet.app` в папку **Applications / Программы**).
  - `UzurNet_arm64.pkg` — автоматический установщик (устанавливает приложение и настраивает права для работы TUN-режима).
- **Intel (x64)**:
  - `UzurNet_x64.dmg` или `UzurNet_x64.pkg`.

> **Примечание (Gatekeeper)**: если вы устанавливаете сборку без подписи Apple Developer Certificate, после переноса в `/Applications` снимите атрибут карантина одной командой в Терминале:
> ```bash
> sudo xattr -cr /Applications/UzurNet.app
> ```

---

## 🛠️ Сборка из исходников

Требования:
- [Node.js](https://nodejs.org/) (v20+)
- [pnpm](https://pnpm.io/) (v9+)
- Windows 10/11 (`x64` / `arm64`) или macOS (`arm64` Apple Silicon M1–M4 / `x64` Intel)

```bash
# 1. Клонирование репозитория
git clone https://github.com/wilszzz/uzurnet.git
cd uzurnet

# 2. Установка зависимостей и подготовка бинарников ядра
pnpm install

# 3. Запуск в режиме разработки
pnpm run dev

# 4. Сборка для Windows (nsis / 7z)
pnpm run build:win

# 5. Сборка для macOS (dmg + pkg)
pnpm run build:mac
```

---

## 📄 Лицензия

Распространяется под лицензией [GPL-3.0](LICENSE).
