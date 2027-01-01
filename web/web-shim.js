'use strict';
/* Call do Rato Web — camada de adaptacao do navegador.
   O renderer desktop (Electron) fala com o processo principal via
   window.calltela (preload.js). No site, esta camada responde as
   mesmas chamadas com o que o navegador permite:
   - seletor de tela: o navegador abre o seletor nativo dele
     (getDisplayMedia) quando a pessoa confirma aqui;
   - tela cheia: Fullscreen API da pagina;
   - atalhos: so com a aba em foco (o navegador nao tem atalho
     global com o jogo focado) — setShortcuts devolve false e a
     tela de configuracoes avisa;
   - iniciar com o Windows / bandeja: nao existe no navegador,
     a secao some das configuracoes;
   - atualizacao: o site sempre serve a versao nova, nao ha
     auto-update nem tela de atualizacao;
   - login Google: abre em outra aba e a pagina aguarda (poll),
     igual ao programa.
   Nenhum convite vai neste arquivo: a pessoa cola o convite na
   tela uma vez e ele fica guardado no navegador dela. */
(function () {
  var WEB_VERSION = 'web-1.0.0';

  function logoSrc() {
    return window.__CALL_DO_RATO_LOGO__ || 'logo-rato.png';
  }

  window.calltela = {
    platform: 'web',

    appInfo: function () {
      return Promise.resolve({
        name: 'Call do Rato',
        version: WEB_VERSION,
        platform: 'web'
      });
    },

    /* Um unico "cartao" no seletor do programa: ao clicar, o
       getDisplayMedia abre o seletor nativo do navegador, onde a
       pessoa escolhe tela inteira, janela ou aba (com a opcao de
       compartilhar o audio, no Chrome/Edge). */
    getSources: function () {
      return Promise.resolve([{
        id: 'web-picker',
        kind: 'screen',
        name: 'Tela, janela ou aba — o navegador abre o seletor',
        thumbnail: logoSrc()
      }]);
    },
    setSelectedSource: function () { return Promise.resolve(true); },

    setFullscreen: function (enabled) {
      try {
        if (enabled) {
          if (document.fullscreenElement) return Promise.resolve(true);
          var p = document.documentElement.requestFullscreen();
          return Promise.resolve(p).then(function () { return true; },
            function () { return false; });
        }
        if (!document.fullscreenElement) return Promise.resolve(true);
        var q = document.exitFullscreen();
        return Promise.resolve(q).then(function () { return true; },
          function () { return false; });
      } catch (e) {
        return Promise.resolve(false);
      }
    },

    /* Sem bandeja no navegador: manter a sala online vale enquanto
       a aba estiver aberta. */
    setHostMode: function () { return Promise.resolve(true); },

    getAutoStart: function () { return Promise.resolve(false); },
    setAutoStart: function () { return Promise.resolve(false); },

    /* O site e sempre a versao atual: nada para atualizar. */
    checkUpdate: function () {
      return Promise.resolve({ status: 'current', version: WEB_VERSION });
    },
    applyUpdate: function () {
      return Promise.resolve({ ok: false, error: 'No site nao ha atualizacao para aplicar: recarregue a pagina para pegar a versao nova.' });
    },
    onUpdateProgress: function () { return function () {}; },

    /* Atalho global nao existe no navegador. Devolver false faz a
       tela de configuracoes avisar que mutar/ensurdecer valem com
       a aba em foco (o tratamento de tecla local ja existe). */
    setShortcuts: function () {
      return Promise.resolve({ mute: false, deafen: false });
    },
    onShortcut: function () { return function () {}; },

    openExternal: function (url) {
      try {
        var win = window.open(String(url || ''), '_blank', 'noopener');
        return Promise.resolve(!!win);
      } catch (e) {
        return Promise.resolve(false);
      }
    }
  };

  /* Logo embutida (o site nao carrega arquivo binario separado) e
     ajustes de texto que so fazem sentido no programa instalado. */
  function applyWebDom() {
    var logo = logoSrc();
    document.querySelectorAll('img[src="logo-rato.png"]').forEach(function (img) {
      img.src = logo;
    });
    var favicon = document.querySelector('link[rel="icon"]');
    if (favicon) favicon.href = logo;

    /* Iniciar com o Windows nao existe no navegador. */
    var autoStart = document.getElementById('auto-start-input');
    if (autoStart) {
      var label = autoStart.closest('label');
      var heading = label && label.previousElementSibling;
      var note = label && label.nextElementSibling;
      if (heading && heading.tagName === 'H3') heading.hidden = true;
      if (label) label.hidden = true;
      if (note && note.classList.contains('modal-note')) note.hidden = true;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyWebDom);
  } else {
    applyWebDom();
  }

  /* Segura a tela acesa enquanto a aba estiver visivel (ajuda quem
     fica na call sem mexer no PC). Opcional e silencioso. */
  function keepAwake() {
    try {
      if (navigator.wakeLock && document.visibilityState === 'visible') {
        navigator.wakeLock.request('screen').catch(function () {});
      }
    } catch (e) { /* sem wake lock, segue normal */ }
  }
  document.addEventListener('visibilitychange', keepAwake);
  keepAwake();
})();
