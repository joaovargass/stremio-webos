// Plain Node stand-in for webos-service. launch.js loads this when that module is absent.
// Same surface launch.js uses: Service(id), activityManager.create, register(name, handler).
// The HTTP server listens without a Luna caller; register('start') is stored and never required.
console.log('[service] node-host adapter');

function Service(id) {
    this.busId = id;
    this.handlers = {};
    this.activityManager = {
        create: function(name, callback) {
            if (typeof callback === 'function') callback({ activityId: name });
        }
    };
}

Service.prototype.register = function(name, handler) {
    this.handlers[name] = handler;
};

module.exports = Service;
