'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { Address, Asset, Keypair, Operation, TransactionBuilder, rpc, scValToNative } = require('@stellar/stellar-sdk');

const LOCAL_PASSPHRASE = 'Standalone Network ; February 2017';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function submitOperation(server, signer, networkPassphrase, operation) {
    const account = await server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase })
        .addOperation(operation).setTimeout(120).build();
    const prepared = await server.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await server.sendTransaction(prepared);
    if (!['PENDING', 'DUPLICATE'].includes(sent.status)) throw new Error(`Transaction was not accepted: ${sent.status}`);
    for (let attempt = 0; attempt < 60; attempt++) {
        const result = await server.getTransaction(sent.hash);
        if (result.status === 'SUCCESS') return result;
        if (result.status === 'FAILED') throw new Error(`Transaction ${sent.hash} failed on-chain`);
        await delay(1000);
    }
    throw new Error(`Transaction ${sent.hash} did not reach confirmation`);
}

async function deployLocalChain({ rpcUrl, horizonUrl, wasmPath }) {
    const server = new rpc.Server(rpcUrl, { allowHttp: true });
    const network = await server.getNetwork();
    if (network.passphrase !== LOCAL_PASSPHRASE) throw new Error('E2E deployment requires the isolated local Stellar network');
    const deployer = Keypair.random();
    const friendbot = new URL('/friendbot', horizonUrl);
    friendbot.searchParams.set('addr', deployer.publicKey());
    const funded = await fetch(friendbot);
    if (!funded.ok) throw new Error(`Friendbot failed: HTTP ${funded.status}`);
    const wasm = fs.readFileSync(wasmPath);
    const wasmHash = crypto.createHash('sha256').update(wasm).digest();
    const upload = await submitOperation(server, deployer, network.passphrase, Operation.uploadContractWasm({ wasm }));
    if (!upload.returnValue || !Buffer.from(scValToNative(upload.returnValue)).equals(wasmHash)) throw new Error('Uploaded WASM hash does not match the compiled contract');
    const deployed = await submitOperation(server, deployer, network.passphrase, Operation.createCustomContract({ address: Address.fromString(deployer.publicKey()), wasmHash }));
    if (!deployed.returnValue) throw new Error('Contract deployment returned no address');
    const contractId = scValToNative(deployed.returnValue);
    if (typeof contractId !== 'string' || !contractId.startsWith('C')) throw new Error('Contract deployment returned an invalid address');
    const asset = new Asset('ORBIT', deployer.publicKey());
    const token = await submitOperation(server, deployer, network.passphrase, Operation.createStellarAssetContract({ asset }));
    if (!token.returnValue || scValToNative(token.returnValue) !== asset.contractId(network.passphrase)) throw new Error('Test token contract address does not match the issued asset');
    return { server, deployer, contractId, tokenId: asset.contractId(network.passphrase), networkPassphrase: network.passphrase };
}

module.exports = { deployLocalChain, submitOperation };
