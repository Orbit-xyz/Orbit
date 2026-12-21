'use strict';

const crypto = require('node:crypto');
const {
    Address, Contract, FeeBumpTransaction, Memo, Networks, StrKey,
    TransactionBuilder, nativeToScVal, scValToNative,
} = require('@stellar/stellar-sdk');

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const chainConfig = () => ({
    contractId: process.env.ORBIT_CONTRACT_ID,
    tokenId: process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
});
const memoFor = (purpose, id) => crypto.createHash('sha256').update('orbit:' + purpose + ':' + id).digest('hex');
const integerUnits = (value) => {
    const text = String(value ?? '').replace(/\.0+$/, '');
    if (!/^[1-9]\d*$/.test(text) || BigInt(text) > (1n << 127n) - 1n) {
        throw httpError(400, 'The token amount must be a positive integer in raw units', 'invalid_amount');
    }
    return BigInt(text);
};
const displayUnits = (value) => {
    const units = BigInt(value);
    return (units / 10000000n).toString() + '.' + (units % 10000000n).toString().padStart(7, '0');
};
const readMember = (object, key) => typeof object?.[key] === 'function' ? object[key]() : object?.[key];

function decodeCall(transaction) {
    const tx = transaction instanceof FeeBumpTransaction ? transaction.innerTransaction : transaction;
    if (tx.operations.length !== 1 || tx.operations[0].type !== 'invokeHostFunction') {
        throw httpError(422, 'Expected exactly one contract invocation', 'wrong_transaction');
    }
    const operation = tx.operations[0];
    const call = readMember(operation.func, 'invokeContract');
    if (!call) throw httpError(422, 'Expected a contract invocation', 'wrong_transaction');
    const address = readMember(call, 'contractAddress');
    let contract;
    if (typeof address === 'string') contract = address;
    else if (typeof address?.contractId === 'function') contract = StrKey.encodeContract(address.contractId());
    else if (address?.contractId?.value) contract = StrKey.encodeContract(address.contractId.value);
    else contract = Address.fromScAddress(address).toString();
    const args = readMember(call, 'args');
    const memo = tx.memo;
    return {
        contract,
        fn: String(readMember(call, 'functionName')),
        args: args.map((arg) => scValToNative(arg)),
        source: operation.source || tx.source,
        transactionSource: tx.source,
        memo: memo.type === 'hash' ? Buffer.from(memo.value).toString('hex') : null,
    };
}

async function confirmedCall(server, txHash, expected, networkPassphrase = chainConfig().networkPassphrase) {
    if (!/^[a-f0-9]{64}$/i.test(txHash || '')) throw httpError(400, 'A valid transaction hash is required', 'invalid_hash');
    const result = await server.getTransaction(txHash.toLowerCase());
    if (result.status !== 'SUCCESS') {
        throw httpError(result.status === 'FAILED' ? 422 : 409,
            result.status === 'FAILED' ? 'The transaction failed on-chain' : 'The transaction is not confirmed yet',
            result.status === 'FAILED' ? 'transaction_failed' : 'transaction_pending');
    }
    if (!result.envelopeXdr) throw httpError(503, 'Confirmed transaction evidence is unavailable', 'evidence_unavailable');
    const tx = TransactionBuilder.fromXDR(result.envelopeXdr, networkPassphrase);
    if (Buffer.from(tx.hash()).toString('hex') !== txHash.toLowerCase()) {
        throw httpError(422, 'The transaction evidence does not match its hash', 'wrong_transaction');
    }
    const call = decodeCall(tx);
    if (call.contract !== expected.contract || call.fn !== expected.fn
        || call.source !== expected.wallet || call.transactionSource !== expected.wallet
        || call.memo !== expected.memo) {
        throw httpError(422, 'The confirmed transaction does not match this request', 'wrong_transaction');
    }
    return { ...call, ledger: result.ledger };
}

async function prepareCall(server, { wallet, contract, fn, args, memo, networkPassphrase }) {
    const account = await server.getAccount(wallet);
    const transaction = new TransactionBuilder(account, { fee: '1000000', networkPassphrase })
        .addOperation(new Contract(contract).call(fn, ...args))
        .addMemo(Memo.hash(Buffer.from(memo, 'hex')))
        .setTimeout(60)
        .build();
    const prepared = await server.prepareTransaction(transaction);
    return prepared.toEnvelope().toXDR('base64');
}

async function verifyGiftPayment(server, batch) {
    const call = await confirmedCall(server, batch.tx_hash, {
        contract: batch.token_contract_id, fn: 'transfer', wallet: batch.created_by_wallet,
        memo: batch.payment_memo,
    });
    if (call.args.length !== 3 || String(call.args[0]) !== batch.created_by_wallet
        || String(call.args[1]) !== batch.destination_wallet
        || BigInt(call.args[2]) !== integerUnits(batch.amount_units)) {
        throw httpError(422, 'Payment has the wrong payer, amount, token, or destination', 'wrong_payment');
    }
    return call;
}

function requireChainConfig(config = chainConfig()) {
    if (!StrKey.isValidContract(config.contractId || '') || !StrKey.isValidContract(config.tokenId || '')) {
        throw httpError(503, 'The Orbit and USDC contracts must be configured', 'chain_unconfigured');
    }
    return config;
}

module.exports = {
    chainConfig, confirmedCall, decodeCall, displayUnits, httpError,
    integerUnits, memoFor, prepareCall, requireChainConfig, verifyGiftPayment,
    Address, nativeToScVal,
};
