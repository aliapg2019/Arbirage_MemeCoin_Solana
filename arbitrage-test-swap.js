// dex-arbitrage-verifier.js
const axios = require('axios');
const BigNumber = require('bignumber.js');
const fs = require('fs');

// Configuration
const CONFIG = {
  DEXSCREENER_PAIR_URL: 'https://api.dexscreener.com/latest/dex/pairs/solana/',
  REQUEST_DELAY_MS: 1000,
  MAX_RETRIES: 3,
  RETRY_DELAY_MS: 2000,
  
  // Swap parameters (similar to DexScreener swap interface)
  SLIPPAGE_TOLERANCE: 1.0, // 1% slippage
  SWAP_FEE_PERCENT: 0.3, // 0.3% swap fee
  SOLANA_TX_FEE: 0.000005, // SOL transaction fee
};

class DexArbitrageVerifier {
  constructor() {
    this.verifiedOpportunities = [];
    this.solPriceUSD = new BigNumber(100); // Default fallback
  }

  // Utility function for delays between requests
  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // HTTP request with retry logic
  async fetchWithRetry(url, retries = CONFIG.MAX_RETRIES) {
    for (let i = 0; i < retries; i++) {
      try {
        const response = await axios.get(url, { timeout: 10000 });
        return response.data;
      } catch (error) {
        if (i === retries - 1) throw error;
        await this.delay(CONFIG.RETRY_DELAY_MS * (i + 1));
      }
    }
  }

  // Get latest pair data from DexScreener
  async getPairData(pairAddress) {
    try {
      await this.delay(CONFIG.REQUEST_DELAY_MS);
      const data = await this.fetchWithRetry(`${CONFIG.DEXSCREENER_PAIR_URL}${pairAddress}`);
      
      if (data && data.pairs && data.pairs.length > 0) {
        return data.pairs[0];
      }
      return null;
    } catch (error) {
      console.error(`❌ Error fetching pair data for ${pairAddress}:`, error.message);
      return null;
    }
  }

  // Calculate minimum output with slippage (like DexScreener swap interface)
  calculateMinOutput(amount, price, slippagePercent = CONFIG.SLIPPAGE_TOLERANCE) {
    const amountBN = new BigNumber(amount);
    const priceBN = new BigNumber(price);
    const slippageBN = new BigNumber(slippagePercent).div(100);
    
    const expectedOutput = amountBN.times(priceBN);
    const minOutput = expectedOutput.times(new BigNumber(1).minus(slippageBN));
    
    return {
      expected: expectedOutput,
      minReceived: minOutput,
      slippageAmount: expectedOutput.minus(minOutput)
    };
  }

  // Calculate swap output with fees and impact (realistic simulation)
  async simulateDexSwap(pairData, inputAmount, isBuy) {
    try {
      if (!pairData || !pairData.priceUsd || !pairData.liquidity) {
        return { success: false, error: 'Invalid pair data' };
      }

      const baseToken = pairData.baseToken;
      const quoteToken = pairData.quoteToken;
      const price = new BigNumber(pairData.priceUsd);
      const liquidity = new BigNumber(pairData.liquidity.usd || pairData.liquidity);
      
      // Calculate price impact based on liquidity
      const tradeValue = new BigNumber(inputAmount).times(price);
      const priceImpact = tradeValue.div(liquidity).times(100); // Simple impact model
      
      // Apply price impact to effective price
      const effectivePrice = isBuy ? 
        price.times(new BigNumber(1).plus(priceImpact.div(100))) : // Buy: higher price
        price.times(new BigNumber(1).minus(priceImpact.div(100))); // Sell: lower price
      
      // Apply swap fee
      const feeMultiplier = new BigNumber(1).minus(CONFIG.SWAP_FEE_PERCENT / 100);
      const amountAfterFee = new BigNumber(inputAmount).times(feeMultiplier);
      
      // Calculate output
      const outputAmount = isBuy ? 
        amountAfterFee.div(effectivePrice) : // Buy: input USD → output tokens
        amountAfterFee.times(effectivePrice); // Sell: input tokens → output USD
      
      // Apply slippage tolerance for minimum received
      const slippageMultiplier = new BigNumber(1).minus(CONFIG.SLIPPAGE_TOLERANCE / 100);
      const minOutputAmount = outputAmount.times(slippageMultiplier);

      return {
        success: true,
        inputAmount: new BigNumber(inputAmount),
        outputAmount: outputAmount,
        minOutputAmount: minOutputAmount,
        effectivePrice: effectivePrice,
        priceImpact: priceImpact,
        feeAmount: new BigNumber(inputAmount).times(CONFIG.SWAP_FEE_PERCENT / 100),
        baseToken: baseToken,
        quoteToken: quoteToken
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // Verify arbitrage opportunity with real-time data
  async verifyArbitrageOpportunity(opportunity) {
    console.log(`\n🔍 VERIFYING: ${opportunity.tokenSymbol}`);
    console.log('='.repeat(60));

    const verificationResult = {
      ...opportunity,
      verification: {
        timestamp: new Date().toISOString(),
        actualSpreadPercent: '0',
        actualProfitUSD: '0',
        actualProfitSOL: '0',
        isProfitable: false,
        swapDetails: {
          buy: {},
          sell: {}
        },
        errors: []
      }
    };

    try {
      // Get latest data for both pools
      console.log(`📊 Fetching latest pool data...`);
      const [poolAData, poolBData] = await Promise.all([
        this.getPairData(opportunity.poolA.id),
        this.getPairData(opportunity.poolB.id)
      ]);

      if (!poolAData || !poolBData) {
        verificationResult.verification.errors.push('Could not fetch pool data');
        return verificationResult;
      }

      console.log(`💰 Pool A (${poolAData.dexId}): $${poolAData.priceUsd}`);
      console.log(`💰 Pool B (${poolBData.dexId}): $${poolBData.priceUsd}`);

      // Calculate actual spread
      const priceA = new BigNumber(poolAData.priceUsd);
      const priceB = new BigNumber(poolBData.priceUsd);
      const actualSpread = priceB.minus(priceA).div(priceA).times(100);
      verificationResult.verification.actualSpreadPercent = actualSpread.toFixed(4);

      console.log(`📈 Spread: ${actualSpread.toFixed(4)}%`);

      // Simulate complete arbitrage path
      const investmentSOL = new BigNumber(opportunity.investmentSOL);
      const investmentUSD = investmentSOL.times(this.solPriceUSD);

      // Step 1: Buy tokens from Pool A (Low price)
      console.log(`\n🛒 STEP 1: BUY from ${poolAData.dexId}`);
      const buyResult = await this.simulateDexSwap(poolAData, investmentUSD.toString(), true);
      
      if (!buyResult.success) {
        verificationResult.verification.errors.push(`Buy failed: ${buyResult.error}`);
        return verificationResult;
      }

      verificationResult.verification.swapDetails.buy = {
        inputAmount: investmentUSD.toString(),
        inputToken: 'USD',
        outputAmount: buyResult.outputAmount.toString(),
        outputToken: buyResult.baseToken.symbol,
        minOutputAmount: buyResult.minOutputAmount.toString(),
        effectivePrice: buyResult.effectivePrice.toString(),
        priceImpact: buyResult.priceImpact.toString(),
        fee: buyResult.feeAmount.toString()
      };

      console.log(`   Input: $${investmentUSD.toFixed(4)}`);
      console.log(`   Output: ${buyResult.outputAmount.toFixed(6)} ${buyResult.baseToken.symbol}`);
      console.log(`   Min Received: ${buyResult.minOutputAmount.toFixed(6)} ${buyResult.baseToken.symbol}`);
      console.log(`   Effective Price: $${buyResult.effectivePrice.toFixed(6)}`);
      console.log(`   Price Impact: ${buyResult.priceImpact.toFixed(4)}%`);
      console.log(`   Fee: $${buyResult.feeAmount.toFixed(4)}`);

      // Step 2: Sell tokens to Pool B (High price)
      console.log(`\n💰 STEP 2: SELL to ${poolBData.dexId}`);
      const sellResult = await this.simulateDexSwap(
        poolBData, 
        buyResult.minOutputAmount.toString(), // Use minimum received for conservative estimate
        false
      );

      if (!sellResult.success) {
        verificationResult.verification.errors.push(`Sell failed: ${sellResult.error}`);
        return verificationResult;
      }

      verificationResult.verification.swapDetails.sell = {
        inputAmount: buyResult.minOutputAmount.toString(),
        inputToken: buyResult.baseToken.symbol,
        outputAmount: sellResult.outputAmount.toString(),
        outputToken: 'USD',
        minOutputAmount: sellResult.minOutputAmount.toString(),
        effectivePrice: sellResult.effectivePrice.toString(),
        priceImpact: sellResult.priceImpact.toString(),
        fee: sellResult.feeAmount.toString()
      };

      console.log(`   Input: ${buyResult.minOutputAmount.toFixed(6)} ${buyResult.baseToken.symbol}`);
      console.log(`   Output: $${sellResult.outputAmount.toFixed(4)}`);
      console.log(`   Min Received: $${sellResult.minOutputAmount.toFixed(4)}`);
      console.log(`   Effective Price: $${sellResult.effectivePrice.toFixed(6)}`);
      console.log(`   Price Impact: ${sellResult.priceImpact.toFixed(4)}%`);
      console.log(`   Fee: $${sellResult.feeAmount.toFixed(4)}`);

      // Calculate net profit
      const proceedsUSD = new BigNumber(sellResult.minOutputAmount.toString());
      const netProfitUSD = proceedsUSD.minus(investmentUSD);
      const netProfitSOL = netProfitUSD.div(this.solPriceUSD);

      // Subtract transaction fees
      const totalTxFees = new BigNumber(CONFIG.SOLANA_TX_FEE * 2).times(this.solPriceUSD); // 2 transactions
      const finalProfitUSD = netProfitUSD.minus(totalTxFees);
      const finalProfitSOL = finalProfitUSD.div(this.solPriceUSD);

      verificationResult.verification.actualProfitUSD = finalProfitUSD.toFixed(4);
      verificationResult.verification.actualProfitSOL = finalProfitSOL.toFixed(8);
      verificationResult.verification.isProfitable = finalProfitUSD.gt(0);

      console.log(`\n📊 ARBITRAGE RESULT:`);
      console.log(`   Investment: $${investmentUSD.toFixed(4)} (${investmentSOL.toString()} SOL)`);
      console.log(`   Proceeds: $${proceedsUSD.toFixed(4)}`);
      console.log(`   Gross Profit: $${netProfitUSD.toFixed(4)}`);
      console.log(`   Tx Fees: $${totalTxFees.toFixed(4)}`);
      console.log(`   Net Profit: $${finalProfitUSD.toFixed(4)} (${finalProfitSOL.toFixed(8)} SOL)`);
      console.log(`   Status: ${finalProfitUSD.gt(0) ? '✅ PROFITABLE' : '❌ UNPROFITABLE'}`);

    } catch (error) {
      console.error(`❌ Verification failed:`, error);
      verificationResult.verification.errors.push(`Verification error: ${error.message}`);
    }

    return verificationResult;
  }

  // Load opportunities from JSON file
  loadOpportunities() {
    try {
      if (!fs.existsSync('opportunities.json')) {
        console.log('❌ opportunities.json not found. Run the main bot first.');
        return [];
      }

      const data = JSON.parse(fs.readFileSync('opportunities.json', 'utf8'));
      console.log(`📁 Loaded ${data.opportunities?.length || 0} opportunities`);
      return data.opportunities || [];
    } catch (error) {
      console.error('❌ Error loading opportunities:', error);
      return [];
    }
  }

  // Run verification on all opportunities
  async runVerification() {
    console.log('🚀 DEX ARBITRAGE VERIFICATION STARTED\n');
    console.log('📋 This simulates exact swaps like DexScreener swap interface');
    console.log('💡 Using minimum received amounts with slippage tolerance\n');

    const opportunities = this.loadOpportunities();
    
    if (opportunities.length === 0) {
      console.log('❌ No opportunities found to verify');
      return;
    }

    console.log(`🔍 Verifying ${opportunities.length} opportunities...\n`);

    for (let i = 0; i < opportunities.length; i++) {
      const opportunity = opportunities[i];
      
      const verifiedOpportunity = await this.verifyArbitrageOpportunity(opportunity);
      this.verifiedOpportunities.push(verifiedOpportunity);

      // Add delay between verifications to avoid rate limiting
      if (i < opportunities.length - 1) {
        console.log('\n⏳ Waiting before next verification...');
        await this.delay(2000);
      }
    }

    // Display summary
    this.displayVerificationSummary();
    
    // Save results
    this.saveVerificationResults();
  }

  // Display verification summary
  displayVerificationSummary() {
    console.log('\n' + '='.repeat(80));
    console.log('🎯 ARBITRAGE VERIFICATION SUMMARY');
    console.log('='.repeat(80));

    const profitable = this.verifiedOpportunities.filter(opp => opp.verification.isProfitable);
    const totalProfitUSD = profitable.reduce((sum, opp) => 
      sum + parseFloat(opp.verification.actualProfitUSD), 0
    );
    const totalProfitSOL = profitable.reduce((sum, opp) => 
      sum + parseFloat(opp.verification.actualProfitSOL), 0
    );

    console.log(`\n📊 Summary:`);
    console.log(`   Total Opportunities: ${this.verifiedOpportunities.length}`);
    console.log(`   Profitable: ${profitable.length}`);
    console.log(`   Success Rate: ${(profitable.length / this.verifiedOpportunities.length * 100).toFixed(1)}%`);
    console.log(`   Total Potential Profit: $${totalProfitUSD.toFixed(4)} (${totalProfitSOL.toFixed(8)} SOL)`);

    console.log(`\n📋 Profitable Opportunities:`);
    profitable.forEach((opp, index) => {
      console.log(`\n   ${index + 1}. ${opp.tokenSymbol}:`);
      console.log(`      Pool A (${opp.poolA.dex}): $${opp.poolA.priceUsd}`);
      console.log(`      Pool B (${opp.poolB.dex}): $${opp.poolB.priceUsd}`);
      console.log(`      Spread: ${opp.verification.actualSpreadPercent}%`);
      console.log(`      Profit: $${opp.verification.actualProfitUSD} (${opp.verification.actualProfitSOL} SOL)`);
    });

    if (profitable.length === 0) {
      console.log('\n⚠️ No profitable opportunities found after verification.');
    } else {
      console.log(`\n🎉 Found ${profitable.length} verified profitable opportunities!`);
    }
  }

  // Save verification results
  saveVerificationResults() {
    try {
      const resultData = {
        timestamp: new Date().toISOString(),
        verificationConfig: {
          slippageTolerance: CONFIG.SLIPPAGE_TOLERANCE,
          swapFeePercent: CONFIG.SWAP_FEE_PERCENT,
          solanaTxFee: CONFIG.SOLANA_TX_FEE
        },
        verifiedOpportunities: this.verifiedOpportunities,
        summary: {
          total: this.verifiedOpportunities.length,
          profitable: this.verifiedOpportunities.filter(opp => opp.verification.isProfitable).length,
          totalProfitUSD: this.verifiedOpportunities
            .filter(opp => opp.verification.isProfitable)
            .reduce((sum, opp) => sum + parseFloat(opp.verification.actualProfitUSD), 0),
          totalProfitSOL: this.verifiedOpportunities
            .filter(opp => opp.verification.isProfitable)
            .reduce((sum, opp) => sum + parseFloat(opp.verification.actualProfitSOL), 0)
        }
      };

      fs.writeFileSync('arbitrage-verification-results.json', JSON.stringify(resultData, null, 2));
      console.log('\n💾 Verification results saved to arbitrage-verification-results.json');
    } catch (error) {
      console.error('Error saving verification results:', error);
    }
  }
}

// Package.json for this module
const packageJson = {
  name: "dex-arbitrage-verifier",
  version: "1.0.0",
  description: "Verify arbitrage opportunities using DexScreener-like swap calculations",
  main: "dex-arbitrage-verifier.js",
  scripts: {
    "verify": "node dex-arbitrage-verifier.js",
    "start": "node index.js"
  },
  dependencies: {
    "axios": "^1.6.0",
    "bignumber.js": "^9.1.2"
  }
};

// Run verification if executed directly
if (require.main === module) {
  const verifier = new DexArbitrageVerifier();
  verifier.runVerification().catch(console.error);
}

module.exports = DexArbitrageVerifier;