import { timingSafeEqual } from "node:crypto";
//#region lib/types/index.js
/** Desktop's private credential verifier, registered as an ordinary Connection provider. */
/** Stable plugin name. */
const name = "host-authentication-desktop";
/** Connection creates Peers; ConnectionAuthentication owns credential verifiers. */
const inject = ["connection", "connection.authentication"];
/**
* Own one Desktop Peer and the verifier accepting its private credential.
* The credential flows only between the Electron main process and its owned Host, never into the browser cookie jar.
* @param ctx - plugin scope owning the Peer and registration.
* @param config - in-memory credential reader from the Desktop startup owner.
*/
function apply(ctx, config) {
	const expected = Buffer.from(config.readSecret(), "ascii");
	const peer = ctx.connection.createPeer({ principal: { kind: "owner" } });
	ctx.connection.authentication.register({ authenticate(request) {
		const cookie = request.headers instanceof Headers ? request.headers.get("cookie") : request.headers.cookie;
		if (typeof cookie !== "string") return void 0;
		let value;
		for (const part of cookie.split(";")) {
			const equals = part.indexOf("=");
			if (equals < 0 || part.slice(0, equals).trim() !== "dsh-desktop-session") continue;
			if (value !== void 0) return void 0;
			value = part.slice(equals + 1).trim();
		}
		if (value === void 0 || !/^[A-Za-z0-9_-]{43}$/u.test(value)) return void 0;
		const actual = Buffer.from(value, "ascii");
		return actual.length === expected.length && timingSafeEqual(actual, expected) ? peer : void 0;
	} });
}
//#endregion
export { apply, inject, name };
