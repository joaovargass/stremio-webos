(function () {
    var TEXTS = {
        en: {
            checking: 'Connecting to BombaFlix…',
            failed: 'BombaFlix cannot reach the home server',
            advice: 'Start the BombaFlix Node host on this Mac. This screen checks again automatically; the shell does not start the server.',
            retry: 'Refresh status'
        },
        pt: {
            checking: 'Conectando ao BombaFlix…',
            failed: 'O BombaFlix não alcança o servidor',
            advice: 'Inicie o host Node do BombaFlix neste Mac. Esta tela verifica de novo automaticamente; o aplicativo não inicia o servidor.',
            retry: 'Atualizar estado'
        }
    };
    var texts = TEXTS[(navigator.language || 'en').slice(0, 2).toLowerCase()] || TEXTS.en;
    var status = document.getElementById('status');
    if (window.location.search !== '?state=offline') {
        status.textContent = texts.checking;
        return;
    }
    var box = document.createElement('div');
    box.className = 'failed';
    var title = document.createElement('div');
    title.className = 'failed-title';
    title.textContent = texts.failed;
    var advice = document.createElement('div');
    advice.className = 'failed-text';
    advice.textContent = texts.advice;
    var button = document.createElement('button');
    button.className = 'retry';
    button.type = 'button';
    button.textContent = texts.retry;
    button.addEventListener('click', function () {
        window.location.replace('?state=retry');
    });
    box.appendChild(title);
    box.appendChild(advice);
    box.appendChild(button);
    status.parentNode.replaceChild(box, status);
    button.focus();
})();
