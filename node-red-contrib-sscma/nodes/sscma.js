const { MsgType } = require("./constants");
const mqtt = require("mqtt");

module.exports = function (RED) {
    "use strict";

    // function updateStatus(node, allNodes) {
    //     let setStatus = setStatusDisconnected;
    //     if (node.connecting) {
    //         setStatus = setStatusConnecting;
    //     } else if (node.connected) {
    //         setStatus = setStatusConnected;
    //     }
    //     setStatus(node, allNodes);
    // }

    function setStatusDisconnected(node, allNodes) {
        if (allNodes) {
            for (const id in node.users) {
                node.users[id].status({ fill: "red", shape: "ring", text: "node-red:common.status.disconnected" });
            }
        } else {
            node.status({ fill: "red", shape: "ring", text: "node-red:common.status.disconnected" });
        }
    }

    function setStatusConnecting(node, allNodes) {
        if (allNodes) {
            for (const id in node.users) {
                node.users[id].status({ fill: "yellow", shape: "ring", text: "node-red:common.status.connecting" });
            }
        } else {
            node.status({ fill: "yellow", shape: "ring", text: "node-red:common.status.connecting" });
        }
    }

    // function setStatusConnected(node, allNodes) {
    //     if (allNodes) {
    //         for (const id in node.users) {
    //             node.users[id].status({ fill: "green", shape: "dot", text: "node-red:common.status.connected" });
    //         }
    //     } else {
    //         node.status({ fill: "green", shape: "dot", text: "node-red:common.status.connected" });
    //     }
    // }

    function SSCMANode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.users = {};
        node.lastCreate = {}; // cached create payloads, replayed on MQTT reconnect
        node.created = {}; // ids whose create the firmware has acknowledged
        node.everConnected = false;
        // Config node state
        node.host = config.host;
        node.mqttport = config.mqttport;
        node.apiport = config.apiport;
        node.clientid = config.clientid;
        node.username = config.username;
        node.password = config.password;
        node.autoConnect = config.autoConnect || true;
        node.connected = false;
        node.connecting = false;
        node.closing = false;
        node.options = {};
        node.queue = [];
        node.brokerurl = "mqtt://" + node.host + ":" + node.mqttport;
        node.api = "v0";

        node.register = function (Node) {
            node.users[Node.id] = Node;
            if (Object.keys(node.users).length === 1) {
                if (node.autoConnect) {
                    node.connect();
                }
                node.request("", "clear", "");
            }
            const dependencies = [];
            RED.nodes.eachNode(function (n) {
                if (n.wires != undefined) {
                    n.wires.forEach((wires) => {
                        let id = n.id;
                        if (Node.id.includes("-")) {
                            // it is a subflow node
                            const subflow = RED.nodes.getNode(Node.z);
                            if (subflow.node.type === "subflow:" + n.z) {
                                id = Node.z + "-" + n.id;
                            }
                            if (wires.includes(Node.id.split("-")[1]) && !dependencies.includes(id) && n.client == node.id && !n.d) {
                                dependencies.push(id);
                            }
                        } else {
                            if (wires.includes(Node.id) && !dependencies.includes(id) && n.client == node.id && !n.d) {
                                dependencies.push(id);
                            }
                        }
                    });
                }
            });
            // only add wires if it is a sscma node
            const dependents = [];
            Node.wires.forEach((wires) => {
                wires.forEach((wire) => {
                    RED.nodes.eachNode(function (n) {
                        let id = n.id;
                        if (Node.id.includes("-")) {
                            // it is a subflow node
                            const subflow = RED.nodes.getNode(Node.z);
                            if (subflow.node.type === "subflow:" + n.z) {
                                id = Node.z + "-" + n.id;
                            }
                        }
                        if (id == wire && !dependents.includes(id) && n.client == node.id && !n.d) {
                            dependents.push(id);
                        }
                    });
                });
            });

            const create = {
                type: Node.type == "capture" ? "save" : Node.type,
                config: Node.config,
                dependencies: dependencies,
                dependents: dependents,
            };
            Node.code = -1;
            Node.status({ fill: "yellow", shape: "ring", text: "node-red:common.status.connecting" });
            node.lastCreate[Node.id] = create;
            node.created[Node.id] = false;
            node.request(Node.id, "create", create);
        };

        node.deregister = function (Node, done, autoDisconnect) {
            const destroy = {
                type: Node.type == "capture" ? "save" : Node.type,
            };
            node.request(Node.id, "destroy", destroy, done);
            delete node.users[Node.id];
            delete node.lastCreate[Node.id];
            delete node.created[Node.id];
            if (node.createRetry[Node.id]) {
                clearTimeout(node.createRetry[Node.id]);
                delete node.createRetry[Node.id];
            }
            if (autoDisconnect && !node.closing && node.connected && Object.keys(node.users).length === 0) {
                node.disconnect(done);
            } else {
                done();
            }
        };

        node.canConnect = function () {
            return !node.connected && !node.connecting;
        };

        node.connect = function (callback) {
            if (node.canConnect()) {
                node.closing = false;
                node.connecting = true;
                //setStatusConnecting(node, true);
                try {
                    if (node.client) {
                        //belt and braces to avoid left over clients
                        node.client.end(true);
                        node.clinet.removeAllListeners();
                        node.clientListeners = [];
                    }
                    node.client = mqtt.connect(node.brokerurl, node.options);
                    node.client.setMaxListeners(0);
                    let callbackDone = false;
                    node.client.on("connect", function (connack) {
                        node.closing = false;
                        node.connecting = false;
                        node.connected = true;
                        if (!callbackDone && typeof callback === "function") {
                            callback();
                        }
                        callbackDone = true;
                        //setStatusConnected(node, true);
                        // Re-subscribe to stored topics
                        for (const s in node.subscriptions) {
                            if (node.subscriptions.hasOwnProperty(s)) {
                                for (const r in node.subscriptions[s]) {
                                    if (node.subscriptions[s].hasOwnProperty(r)) {
                                        node.subscribe(node.subscriptions[s][r]);
                                    }
                                }
                            }
                        }
                        const topic = "sscma/" + node.api + "/" + node.clientid + "/node/out/+";
                        node.client.subscribe(topic, function (err) {
                            if (err) {
                                console.log(err);
                            }
                        });
                        // On reconnect (e.g. after an MQTT broker restart) the firmware
                        // node registry may be empty — replay the cached create for
                        // every registered user. The initial connect is skipped because
                        // the register-time create is still queued on the mqtt client.
                        if (node.everConnected) {
                            node.scheduleCreateReplay(500);
                        }
                        node.everConnected = true;
                    });
                    node.client.on("message", function (topic, message) {
                        const id = topic.split("/").slice(-1)[0];
                        if (node.users[id]) {
                            try {
                                const payload = JSON.parse(message);

                                if (payload.name === "create") {
                                    // a create response arrived for this node: stop its retry timer
                                    if (node.createRetry[id]) {
                                        clearTimeout(node.createRetry[id]);
                                        delete node.createRetry[id];
                                    }
                                    if (payload.code == 0) {
                                        node.created[id] = true;
                                    }
                                    if (payload.code != 0 && String(payload.data).indexOf("restarting") !== -1) {
                                        // the firmware service is restarting (e.g. a resolution
                                        // mode switch); the broker stays up so no reconnect event
                                        // will fire — schedule a replay once it should be back
                                        node.scheduleCreateReplay(20000);
                                    }
                                }
                                // MA_EEXIST on a create for a node the firmware already acknowledged:
                                // the broker or Node-RED reconnected, the cached create was replayed
                                // and the firmware node is still there. That is the healthy state
                                // after a reconnect, so treat it as connected instead of surfacing
                                // "Node already exists". A node that was never created keeps the
                                // error (e.g. a second singleton such as a second camera).
                                const alreadyThere = payload.name === "create" && payload.code == 11 && node.created[id];
                                if (payload.name === "enabled") {
                                    if (payload.data === true) {
                                        node.users[id].status({ fill: "blue", shape: "dot", text: "running" });
                                    } else {
                                        node.users[id].status({ fill: "gray", shape: "dot", text: "idle" });
                                    }
                                } else if (payload.code == 0 || alreadyThere) {
                                    if (node.users[id].code != 0) {
                                        node.users[id].status({ fill: "green", shape: "ring", text: "node-red:common.status.connected" });
                                    }
                                } else {
                                    node.users[id].status({ fill: "red", shape: "ring", text: payload.data });
                                }
                                node.users[id].code = alreadyThere ? 0 : payload.code;
                                const msg = {
                                    payload: payload,
                                };
                                node.users[id].message(msg);
                            } catch (err) {
                                console.log("Error parsing message: " + err);
                            }
                        }
                    });
                    node.client.on("reconnect", function () {
                        setStatusConnecting(node, true);
                    });
                    node.client.on("disconnect", function () {
                        node.connected = false;
                        setStatusDisconnected(node, true);
                    });
                    node.client.on("close", function () {
                        if (node.connected) {
                            node.connected = false;
                            setStatusDisconnected(node, true);
                        } else if (node.connecting) {
                            node.connecting = false;
                            setStatusConnecting(node, true);
                        }
                    });
                    node.client.on("error", function (err) {
                        console.log(err);
                    });
                } catch (err) {
                    console.log(err);
                }
            }
        };

        node.disconnect = function (callback) {
            const _callback = function () {
                if (node.connected || node.connecting) {
                    setStatusDisconnected(node, true);
                }
                if (node.client) {
                    node.client.removeAllListeners();
                }
                node.connecting = false;
                node.connected = false;
                callback && typeof callback == "function" && callback();
            };
            if (!node.client) {
                return _callback();
            }
            if (node.closing) {
                return _callback();
            }

            /**
             * Call end and wait for the client to end (or timeout)
             * @param {mqtt.MqttClient} client The broker client
             * @param {number} ms The time to wait for the client to end
             * @returns
             */
            const waitEnd = (client, ms) => {
                return new Promise((resolve, reject) => {
                    node.closing = true;
                    if (!client) {
                        resolve();
                    } else {
                        const t = setTimeout(() => {
                            //clean end() has exceeded WAIT_END, lets force end!
                            client && client.end(true);
                            resolve();
                        }, ms);
                        client.end(() => {
                            clearTimeout(t);
                            resolve();
                        });
                    }
                });
            };
            waitEnd(node.client, 2000)
                .then(() => {
                    _callback();
                })
                .catch((e) => {
                    _callback();
                });
        };

        node.request = function (id, cmd, data, done) {
            const topic = "sscma/" + node.api + "/" + node.clientid + "/node/in/" + id;
            const msg = {
                name: cmd,
                type: MsgType.REQUEST,
                data: data,
            };
            const options = {
                qos: 0,
            };
            // console.log("Sending request: " + topic + " " + JSON.stringify(msg));
            node.client.publish(topic, JSON.stringify(msg), options, function (err) {
                if (err) {
                    console.error("Error sending request: " + err);
                } else {
                    if (done) {
                        done();
                    }
                }
            });
        };

        // Re-send a node's cached create until a create response arrives; used to
        // recover the firmware node registry after an sscma-node service restart
        // (the MQTT broker stays up, so there is no reconnect event to hook).
        node.createRetry = {};
        node.scheduleNodeCreateRetry = function (id, delay) {
            if (!node.users[id] || !node.lastCreate[id] || node.createRetry[id]) {
                return;
            }
            node.createRetry[id] = setTimeout(function () {
                delete node.createRetry[id];
                const u = node.users[id];
                if (!u || !node.lastCreate[id]) {
                    return;
                }
                u.code = -1;
                u.status({ fill: "yellow", shape: "ring", text: "reconnecting" });
                node.request(id, "create", node.lastCreate[id]);
                node.scheduleNodeCreateRetry(id, 15000); // re-arm until the create response clears us
            }, delay);
        };
        node.scheduleCreateReplay = function (delay) {
            for (const id in node.lastCreate) {
                if (node.lastCreate.hasOwnProperty(id)) {
                    node.scheduleNodeCreateRetry(id, delay);
                }
            }
        };

        node.on("close", function (done) {
            node.disconnect(function () {
                done();
            });
        });
    }
    RED.nodes.registerType("sscma", SSCMANode);
};
