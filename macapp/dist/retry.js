(function () {
    var TEXTS = {
        en: {
            failed: 'Cinder cannot reach the home server',
            advice: 'Start the Cinder Node host on this Mac, then try again. The shell does not start the server itself.',
            retry: 'Try again'
        },
        pt: {
            failed: 'O Cinder não alcança o servidor',
            advice: 'Inicie o host Node do Cinder neste Mac e tente de novo. O aplicativo não inicia o servidor.',
            retry: 'Tentar de novo'
        }
    };
    var texts = TEXTS[(navigator.language || 'en').slice(0, 2).toLowerCase()] || TEXTS.en;
    var fallback = 'http://127.0.0.1:8080/';
    var url = window.__CINDER_HOME_SERVER_URL__ || fallback;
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
        window.location.replace(url);
    });
    box.appendChild(title);
    box.appendChild(advice);
    box.appendChild(button);
    var status = document.getElementById('status');
    status.parentNode.replaceChild(box, status);
    button.focus();
})();
