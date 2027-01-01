# Call do Rato Web

O Call do Rato como site: a tropa abre o link no navegador
(Chrome ou Edge no computador), cola o convite uma vez e entra na
mesma Sala Geral. Sem instalar nada e sem login.

## Como funciona

- Mesma base de sempre: servidor LiveKit no PC do Carllos (precisa
  estar ligado), mesmo convite, mesmo chat, membros, voz,
  transmissão de tela, soundboard, perfil e configurações.
- SEM LOGIN (desde a web-2.0.0, decisão do Carllos): nada de conta,
  Google ou vincular login. Entrada só com o convite guardado no
  navegador; nome/perfil/soundboard ficam locais neste navegador.
- Desempenho: entrar na call reaproveita a conexão já aberta da
  sala (promoção lobby -> call, sem reconectar); diagnóstico
  mostra o caminho real da mídia (candidato/protocolo/relay e
  jitter buffer da voz); em relay/TCP o teto inicial da tela é
  menor para não encher a fila e atrasar a voz. Para tirar o
  TCP do caminho, ver a seção de UDP (playit.gg) no
  GUIA-SERVIDOR-PC.md do pacote do servidor.
- O convite nunca vai no código do site nem no link: cada pessoa
  cola o convite na tela uma vez e ele fica guardado no navegador
  dela. O botão de copiar convite copia só o código, sem texto ao
  redor (web-2.0.1); colar o texto gigante antigo continua
  funcionando.
- O site é gerado do mesmo código da interface do programa
  (`../calltela/renderer`) por `build-web.js`, com `web-shim.js`
  respondendo no navegador as chamadas que no programa iam para o
  Electron. Publicar uma versão nova do site = rodar o build e
  subir a pasta `dist/` para `web/` no repositório
  CallTela-updates (a poda da raiz protege `web/` igual protege
  `mobile/`).

## Limites do navegador (honesto)

- Atalhos de mutar/ensurdecer/push-to-talk só funcionam com a aba
  em foco. Não existe atalho global com o jogo em foco.
- Áudio do sistema na live: o Chrome/Edge oferece compartilhar o
  áudio ao escolher tela inteira ou aba (marcar a caixinha no
  seletor). Janela vai sem áudio, igual ao programa.
- Notificações funcionam com a aba aberta (mesmo em segundo
  plano), se a pessoa permitir. Fechou a aba, saiu da sala.
- Não há iniciar com o Windows nem bandeja: manter a sala online
  vale enquanto a aba estiver aberta.
- No celular, o site abre, mas transmitir tela pelo navegador do
  celular não é suportado; para isso segue o aplicativo Android.
