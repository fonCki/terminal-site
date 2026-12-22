#!/usr/bin/env node
// Prints the PASSWORD_SCRYPT value for a new dashboard password.
//
//   node set-password.js            (asks for the password, input hidden)
//
// Put the printed value in the auth Lambda's PASSWORD_SCRYPT variable.
const crypto = require('crypto');
const readline = require('readline');

function ask(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        rl._writeToOutput = (text) => { if (text.includes(question)) rl.output.write(text); };
        rl.question(question, (answer) => { rl.close(); process.stderr.write('\n'); resolve(answer); });
    });
}

(async () => {
    const password = await ask('New dashboard password: ');
    if (password.length < 16) {
        console.error('Use at least 16 characters.');
        process.exit(1);
    }
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64);
    console.log(`${salt.toString('hex')}:${hash.toString('hex')}`);
})();
