# PR-Worker

Комментарий в GitHub Issue превращается в обычный pull request, который можно проверить и отклонить. OpenCode работает на копии исходников; отдельные jobs проверяют результат, снимают интерфейс, публикуют PR и при необходимости возвращают замечания на доработку. Постоянный сервер, очередь и база данных не нужны.

[English](README.md) · [Настройка и ограничения](docs/configuration.ru.md) · [Эксплуатация, безопасность и диагностика](docs/operations.ru.md) · [Безопасность](SECURITY.md) · [Проверки и измерения](docs/verification.md)

Поддерживаются npm и [pnpm-workspaces с точной версией 10.28.1](docs/configuration.ru.md#pnpm-и-безопасный-пилот). Для приватного репозитория сначала явно разрешите отпечаток lock-файла: публичный npm видит имена и версии пакетов. [Что сохраняется после задачи](docs/configuration.ru.md#какие-данные-остаются).

## Посмотреть в действии

[Задача о футере](https://github.com/krimax409/pr-worker/issues/1) → [запуск Actions](https://github.com/krimax409/pr-worker/actions/runs/51167878010) → [готовый PR](https://github.com/krimax409/pr-worker/pull/3). Ревьюер нашёл черновую подпись; coding-агент исправил её, а [следующий комментарий](https://github.com/krimax409/pr-worker/pull/3#issuecomment-7967599846) уменьшил шрифт в том же PR. В [отдельном PR](https://github.com/krimax409/pr-worker/pull/4) ускорена анимация меню. GitHub, OpenCode, PR-Agent и Chromium настоящие; вместо платных моделей использован локальный детерминированный API.

[До](docs/media/before-desktop.png) / [после](docs/media/after-desktop.png) · [Мобильный экран](docs/media/after-mobile.png) · [Финальное ревью](docs/media/final-report.png) · [Видео GitHub](docs/media/scenario.mp4) · [Анимация меню](docs/media/menu-comparison.gif) · [Происхождение](docs/media/provenance.md)

## Подключить

1. Начните с тестового репозитория. В **Settings → Actions → General** разрешите Actions создавать pull requests. Не выдавайте write-доступ всем jobs по умолчанию.
2. Добавьте ключ выбранного провайдера в **Actions Secrets** под именем `WORKER_API_KEY`. Выбранный провайдер получит релевантные исходники и текст задачи. Задайте предел расходов у провайдера.
3. На default-ветке создайте `.github/workflows/pr-worker.yml`:

<!-- minimal:begin -->
```yaml
name: PR-Worker
on:
  issue_comment:
    types:
      - created
  workflow_dispatch:
    inputs:
      warm_visuals:
        type: boolean
        description: Also seed verified Playwright and FFmpeg archives
        required: false
        default: false
permissions: {}
jobs:
  agent:
    permissions:
      actions: write
      contents: write
      issues: write
      pull-requests: write
      checks: read
    uses: krimax409/pr-worker/.github/workflows/agent.yml@2d29b5f6fbc75075122109571cd78bf9759eb38e
    secrets:
      WORKER_API_KEY: ${{ secrets.WORKER_API_KEY }}
```
<!-- minimal:end -->

По умолчанию выбран OpenAI-совместимый Chat Completions на api.openai.com/v1, алиас `coder`, модель `gpt-4.1-mini`, effort `none`. Для собственного шлюза API укажите его фактический HTTPS-адрес, протокол и ID модели: [готовый конфиг](examples/compatible-gateway/config.yml). У проекта нет встроенного доступа к закрытому сервису. Без отдельного файла эти значения можно задать в `jobs.agent.with`: `base_url`, `model_id`, `protocol`, `language: ru`.

4. Опишите изменение в Issue и оставьте `@worker fix`. С настроенным алиасом, разрешающим high:

```text
@worker fix --model coder --effort high --preview
Обнови описание в футере. Не меняй ссылки и проверь ширину 390 px.
```

Бот поставит реакцию и обновит один статусный комментарий. Финал содержит фактические проверки, ссылку на PR и доступное превью. Следующий комментарий под тем же PR, например `@worker fix Сделай текст немного меньше.`, обновит ту же ветку. Мерджить в основную ветку бот не умеет.

## Что можно написать

| Команда | Зачем |
|---|---|
| `fix` | Исправить Issue или доработать существующий PR. |
| `plan`, `ask` | Получить план или ответ; запись исходников выключена. |
| `review` | Проверить открытый PR независимым PR-Agent. |
| `retry` | Повторить задачу с актуального состояния ветки. |
| `preview` | Получить снимки: для PR настоящий merge base сравнивается с head. |
| `stop`, `status` | Отменить или проверить конкретный авторизованный workflow. |
| `help` | Посмотреть справку. |

Команда начинается строго с триггера. По умолчанию работают `@worker` и `/pr-worker`; заменить их можно в доверенной конфигурации. Поддерживаются многострочный текст, `--model`, `--effort`, `--preview` и запись `@worker fix coder high`. Вариант, который модель не поддерживает, завершится понятной ошибкой. Сменить бюджет, endpoint, команды запуска и права из комментария нельзя.

## Проверки и демонстрации

Текст и документация могут обойтись без установки зависимостей. CSS/компоненты поднимают уровень проверки до frontend, логика приложения до full. Если функциональные проверки необходимы и не заданы, бот не публикует «успешный» PR. Доступны команды в виде массива аргументов, закреплённый образ проверки и вспомогательные сервисы только в изолированном loopback.

Превью строится из отдельных исходников «до» и «после». Поддерживаются desktop/mobile/tablet, отдельный компонент, клики и поля ввода, PNG, GIF, MP4 и анимированный WebP. Для приватного репозитория рекомендуем обычный Actions artifact: внешнее S3-хранилище выключено по умолчанию. Клиенту может понадобиться вход в GitHub для скачивания.

Для PR-Agent добавьте **отдельный** `WORKER_REVIEW_KEY`, включите `review.enabled` и выберите reviewer-модель. Значимые замечания из структурированного ответа запускают до двух повторных итераций. Если интеграция недоступна, это видно в отчёте. Время и токены не подставляются из примера; локальную оценку стоимости бот отличает от счёта провайдера.

## Материалы

- [Семь рабочих примеров подключения](examples), [расширенная конфигурация на русском](docs/configuration.ru.md), [полная таблица опций](docs/configuration.md).
- [Модель доверия](SECURITY.md), [архитектура и исследованные upstream-проекты](docs/architecture.md), [диагностика](docs/troubleshooting.md).
- [Фактические тесты, замеры и ограничения](docs/verification.md), [сборка, разработка и релизы](CONTRIBUTING.md), [MIT](LICENSE).

Разработка: `npm ci && npm run check`. Для независимой проверки настоящих бинарников OpenCode/PR-Agent, Chromium и FFmpeg без расходов: `WORKER_RUN_ENGINE=1 WORKER_RUN_REVIEW=1 WORKER_RUN_VISUAL=1 npm run test:integration`. Linux и Docker обязательны для изоляции; для self-hosted нужны одноразовые runners.
