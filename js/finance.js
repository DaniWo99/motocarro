/**
 * MOTOR FINANCIERO DE MI MOTOCARRO
 * - KPIs de Dashboard (flujo de caja vs. utilidad neta real)
 * - Estado de las 36 cuotas de Rappi, pagos parciales, excedentes y abonos a capital
 * - Simulación estimada de recálculo por abonos extraordinarios
 * - Estadísticas y proyecciones basadas en los días laborales configurados
 */

import {
  LOAN_INITIAL_CAPITAL,
  LOAN_SIMULATION_PARAMS,
  RAPPI_ORIGINAL_SCHEDULE,
  getInstallmentDueDate,
  calcPMT
} from './loan-data.js';
import {
  DEFAULT_SETTINGS,
  getBogotaNow,
  formatDateStr,
  isScheduledWorkDay,
  getExpectedDailyRate,
  isExpenseDeducted,
  cleanExpenseDescription
} from './utils.js';

/**
 * Calcula el estado completo del préstamo Rappi a partir del calendario oficial
 * y todos los pagos / abonos registrados por el usuario.
 */

/**
 * Calcula los intereses y seguro reales causados hasta una fecha de pago anticipado.
 * Si paymentDate < dueDate, descuenta los días de interés y seguro que aún no han corrido.
 */
export function calcEarlyPaymentSavings(balance, daysInCycle, origInterest, origInsurance, dueDate, paymentDate) {
  if (!paymentDate || !dueDate || paymentDate >= dueDate || balance <= 0) {
    return {
      isEarly: false,
      daysEarly: 0,
      elapsedDays: daysInCycle,
      actualInterest: origInterest,
      actualInsurance: origInsurance,
      earlySavings: 0
    };
  }
  const [dy, dm, dd] = dueDate.split('-').map(Number);
  const [py, pm, pd] = paymentDate.split('-').map(Number);
  const dueMs = Date.UTC(dy, dm - 1, dd);
  const payMs = Date.UTC(py, pm - 1, pd);
  const daysEarly = Math.max(0, Math.round((dueMs - payMs) / 86400000));
  const elapsedDays = Math.max(0, daysInCycle - daysEarly);

  const rD = LOAN_SIMULATION_PARAMS.dailyInterestRate;
  const insD = LOAN_SIMULATION_PARAMS.dailyInsuranceRate;
  const actualInterest = Number((balance * (Math.pow(1 + rD, elapsedDays) - 1)).toFixed(2));
  const actualInsurance = Number((balance * (insD * elapsedDays)).toFixed(2));
  const earlySavings = Math.max(
    0,
    Number(((origInterest - actualInterest) + (origInsurance - actualInsurance)).toFixed(2))
  );

  return {
    isEarly: daysEarly > 0,
    daysEarly,
    elapsedDays,
    actualInterest,
    actualInsurance,
    earlySavings
  };
}

export function computeLoanState(loanPayments = [], settings = DEFAULT_SETTINGS, todayStr = null) {
  const activePayments = loanPayments.filter((p) => !p.deleted);
  const firstDueDate = settings.firstDueDate || '2026-12-21';
  const today = todayStr || getBogotaNow().dateStr;

  const rM = LOAN_SIMULATION_PARAMS.monthlyInterestRate;
  const rD = LOAN_SIMULATION_PARAMS.dailyInterestRate;
  const insD = LOAN_SIMULATION_PARAMS.dailyInsuranceRate;

  // Mapear pagos por cuota (1..36) y abonos extraordinarios independientes
  const paymentsByInst = new Map();
  const extraAfterInst = new Map(); // 0 = antes de cuota 1, 1..35 = después de cuota k
  let totalExtraCapital = 0;
  let totalPaidToRappi = 0;
  let totalContractualPayments = 0;
  let totalOtherCharges = 0;

  const addExtra = (afterN, amt) => {
    if (amt <= 0) return;
    extraAfterInst.set(afterN, (extraAfterInst.get(afterN) || 0) + amt);
  };

  // Precalcular fechas de vencimiento para ubicar abonos independientes cronológicamente
  const dueDates = RAPPI_ORIGINAL_SCHEDULE.map((r) => getInstallmentDueDate(r.number, firstDueDate));

  for (const p of activePayments) {
    const paid = Number(p.amount_paid || 0);
    totalPaidToRappi += paid;

    if (p.payment_type === 'extra_capital') {
      const capAmt = Number(p.extra_capital_amount || paid);
      totalExtraCapital += capAmt;
      // Ubicar en qué punto del calendario ocurrió el abono independiente
      let afterN = 0;
      for (let i = 0; i < dueDates.length; i++) {
        if ((p.payment_date || '') >= dueDates[i]) {
          afterN = i + 1;
        }
      }
      addExtra(Math.min(afterN, 35), capAmt);
    } else if (p.installment_number) {
      const n = Number(p.installment_number);
      const applied = Number(p.applied_to_installment || Math.min(paid, Number(p.contractual_amount || paid)));
      totalContractualPayments += applied;
      if (!paymentsByInst.has(n)) paymentsByInst.set(n, []);
      paymentsByInst.get(n).push(p);

      const excess = Number(p.excess_amount || 0);
      if (excess > 0) {
        if (p.excess_application === 'extra_capital') {
          const capAmt = Number(p.extra_capital_amount || excess);
          totalExtraCapital += capAmt;
          addExtra(n, capAmt);
        } else if (p.excess_application === 'next_installment' && n < 36) {
          const nextNum = n + 1;
          if (!paymentsByInst.has(nextNum)) paymentsByInst.set(nextNum, []);
          paymentsByInst.get(nextNum).push({
            ...p,
            applied_to_installment: excess,
            _fromExcessOf: n
          });
          totalContractualPayments += excess;
        } else if (p.excess_application === 'other_charges') {
          totalOtherCharges += excess;
        }
      }
    }
  }

  // Recálculo secuencial exacto (modo Rappi: reducir valor de cuotas manteniendo las 36 cuotas)
  let runningBalance = LOAN_INITIAL_CAPITAL;
  let currentFixedCI = LOAN_SIMULATION_PARAMS.fixedPrincipalPlusInterest;
  const hasExtraCapital = totalExtraCapital > 0;

  // Aplicar abonos extraordinarios previos a la cuota 1 (si existen)
  const extraBefore1 = extraAfterInst.get(0) || 0;
  if (extraBefore1 > 0) {
    const appliedExtra = Math.min(runningBalance, extraBefore1);
    runningBalance = Number(Math.max(0, runningBalance - appliedExtra).toFixed(2));
    currentFixedCI = Math.max(0, currentFixedCI - calcPMT(rM, 36, appliedExtra));
  }

  let paidInstallmentsCount = 0;
  let partialInstallmentsCount = 0;
  let overdueInstallmentsCount = 0;
  let amortizedCapitalFromInstallments = 0;
  let financialCostPaid = totalOtherCharges;

  let originalTotalLoan = 0;
  let updatedTotalLoan = 0;
  let originalRemainingTotal = 0;
  let updatedRemainingTotal = 0;
  let originalRemainingInterest = 0;
  let updatedRemainingInterest = 0;
  let originalRemainingInsurance = 0;
  let updatedRemainingInsurance = 0;

  const installments = RAPPI_ORIGINAL_SCHEDULE.map((orig, idx) => {
    const dueDate = dueDates[idx];
    const days = Math.max(1, Math.round((orig.insurance / orig.balance) / insD));
    originalTotalLoan += orig.installment;

    let balance = orig.balance;
    let interest = orig.interest;
    let insurance = orig.insurance;
    let capital = orig.capital;
    let installment = orig.installment;
    const fee = orig.fee;

    // Si ya hubo algún abono a capital acumulado hasta aquí, recalcular con la fórmula exacta de Rappi
    if (Math.abs(runningBalance - orig.balance) > 0.05) {
      balance = Number(runningBalance.toFixed(2));
      if (balance <= 0.01) {
        interest = 0;
        insurance = 0;
        capital = 0;
        installment = 0;
      } else {
        interest = Number((balance * (Math.pow(1 + rD, days) - 1)).toFixed(2));
        insurance = Number((balance * (insD * days)).toFixed(2));
        capital = orig.number === 36
          ? balance
          : Number(Math.min(balance, Math.max(0, currentFixedCI - interest)).toFixed(2));
        installment = Number((capital + interest + insurance + fee).toFixed(2));
      }
    }

    updatedTotalLoan += installment;

    const list = paymentsByInst.get(orig.number) || [];
    const directPays = list.filter((p) => !p._fromExcessOf);
    const earliestPayDate = directPays.length > 0
      ? directPays.map((p) => p.payment_date).filter(Boolean).sort()[0]
      : null;

    // Si el pago de esta cuota se hizo ANTES del vencimiento, calcular intereses/seguro reales corridos
    const earlyInfo = earliestPayDate
      ? calcEarlyPaymentSavings(balance, days, interest, insurance, dueDate, earliestPayDate)
      : { isEarly: false, daysEarly: 0, elapsedDays: days, actualInterest: interest, actualInsurance: insurance, earlySavings: 0 };

    const effectiveInterest = earlyInfo.isEarly ? earlyInfo.actualInterest : interest;
    const effectiveInsurance = earlyInfo.isEarly ? earlyInfo.actualInsurance : insurance;
    const effectiveInstallment = earlyInfo.isEarly
      ? Number((capital + effectiveInterest + effectiveInsurance + fee).toFixed(2))
      : installment;

    const totalDirectPaid = directPays.reduce((acc, p) => acc + Number(p.amount_paid || 0), 0);
    const excessFromPrev = list.filter((p) => p._fromExcessOf).reduce((acc, p) => acc + Number(p.applied_to_installment || 0), 0);
    const paidRaw = totalDirectPaid + excessFromPrev;

    const paidForThis = Math.min(effectiveInstallment, paidRaw);
    const remaining = Math.max(0, Number((effectiveInstallment - paidForThis).toFixed(2)));
    const ratio = effectiveInstallment > 0 ? Math.min(1, paidForThis / effectiveInstallment) : 1;

    // Si pagó anticipado y el total pagado cubre la cuota efectiva, el ahorro de intereses/seguro va directo a capital
    let earlyExtraCapital = 0;
    if (earlyInfo.isEarly && paidRaw >= effectiveInstallment) {
      const explicitExtraAlreadyCounted = extraAfterInst.get(orig.number) || 0;
      const totalExcessOverEffective = Math.max(0, Number((paidRaw - effectiveInstallment).toFixed(2)));
      earlyExtraCapital = Math.max(0, Number((totalExcessOverEffective - explicitExtraAlreadyCounted).toFixed(2)));
      if (earlyExtraCapital > 0) {
        totalExtraCapital += earlyExtraCapital;
        addExtra(orig.number, earlyExtraCapital);
      }
    }

    amortizedCapitalFromInstallments += capital * ratio;
    financialCostPaid += (effectiveInterest + effectiveInsurance + fee) * ratio;

    let status = 'pending';
    if (remaining <= 1) {
      status = 'paid';
      paidInstallmentsCount++;
    } else if (paidForThis > 0) {
      status = dueDate < today ? 'overdue' : 'partial';
      partialInstallmentsCount++;
      if (dueDate < today) overdueInstallmentsCount++;
    } else if (dueDate < today) {
      status = 'overdue';
      overdueInstallmentsCount++;
    }

    if (status !== 'paid') {
      const origRem = Math.max(0, Number((orig.installment - paidForThis).toFixed(2)));
      originalRemainingTotal += origRem;
      updatedRemainingTotal += remaining;
      originalRemainingInterest += orig.interest * (1 - ratio);
      updatedRemainingInterest += interest * (1 - ratio);
      originalRemainingInsurance += orig.insurance * (1 - ratio);
      updatedRemainingInsurance += insurance * (1 - ratio);
    }

    // Avanzar saldo tras la amortización de esta cuota
    runningBalance = Number(Math.max(0, balance - capital).toFixed(2));

    // Aplicar abono extraordinario a capital registrado al pagar esta cuota (reduce TODAS las cuotas futuras)
    const extraHere = extraAfterInst.get(orig.number) || 0;
    if (extraHere > 0 && orig.number < 36 && runningBalance > 0) {
      const appliedExtra = Math.min(runningBalance, extraHere);
      runningBalance = Number(Math.max(0, runningBalance - appliedExtra).toFixed(2));
      const remainingPeriods = 36 - orig.number;
      currentFixedCI = Math.max(0, currentFixedCI - calcPMT(rM, remainingPeriods, appliedExtra));
    }

    const latestPayment = list
      .filter((p) => !p._fromExcessOf)
      .sort((a, b) => (b.payment_date || '').localeCompare(a.payment_date || ''))[0];

    return {
      number: orig.number,
      dueDate,
      days,
      balance,
      capital,
      interest,
      insurance,
      fee,
      installment,
      originalInstallment: orig.installment,
      originalBalance: orig.balance,
      originalInterest: orig.interest,
      originalInsurance: orig.insurance,
      status,
      paidAmount: Number(paidForThis.toFixed(2)),
      remainingAmount: remaining,
      actualPaymentDate: latestPayment?.payment_date || null,
      payments: list
    };
  });

  const pendingCapital = Math.max(
    0,
    Number((LOAN_INITIAL_CAPITAL - amortizedCapitalFromInstallments - totalExtraCapital).toFixed(2))
  );

  const nextInstallment = installments.find((i) => i.status !== 'paid') || null;
  const originalEndDate = installments[installments.length - 1].dueDate;
  const originalFinancialCost = Number((originalTotalLoan - LOAN_INITIAL_CAPITAL).toFixed(2));
  const pendingTotalDebt = Number(updatedRemainingTotal.toFixed(2));
  const pendingFinancialCost = Math.max(0, Number((pendingTotalDebt - pendingCapital).toFixed(2)));

  const estimatedInterestSaved = Math.max(0, Number((originalRemainingInterest - updatedRemainingInterest).toFixed(2)));
  const estimatedTotalSaved = Math.max(
    0,
    Number(((originalRemainingInterest + originalRemainingInsurance) - (updatedRemainingInterest + updatedRemainingInsurance)).toFixed(2))
  );
  const monthlySavingsNext = nextInstallment
    ? Math.max(0, Number((nextInstallment.originalInstallment - nextInstallment.installment).toFixed(2)))
    : 0;

  const finalHasExtra = totalExtraCapital > 0;
  const simulation = {
    mode: 'lower_payments',
    hasExtraCapital: finalHasExtra,
    isSimulated: finalHasExtra,
    rows: installments
      .filter((i) => i.status !== 'paid')
      .map((u) => ({
        number: u.number,
        dueDate: u.dueDate,
        balance: u.balance,
        capital: u.capital,
        interest: u.interest,
        insurance: u.insurance,
        installment: u.installment
      })),
    estimatedEndDate: pendingCapital <= 0.01 ? 'Pagado' : originalEndDate,
    monthsSaved: 0,
    monthlySavingsNext,
    estimatedInterestSaved,
    estimatedTotalSaved,
    originalRemainingTotal: Number(originalRemainingTotal.toFixed(2)),
    simulatedRemainingTotal: Number(updatedRemainingTotal.toFixed(2))
  };

  return {
    initialCapital: LOAN_INITIAL_CAPITAL,
    originalTotalLoan: Number(originalTotalLoan.toFixed(2)),
    originalFinancialCost,
    pendingCapital,
    pendingTotalOriginal: Number(originalRemainingTotal.toFixed(2)),
    pendingTotalDebt,
    pendingFinancialCost,
    amortizedCapital: Number((amortizedCapitalFromInstallments + totalExtraCapital).toFixed(2)),
    totalExtraCapital: Number(totalExtraCapital.toFixed(2)),
    totalPaidToRappi: Number(totalPaidToRappi.toFixed(2)),
    totalContractualPayments: Number(totalContractualPayments.toFixed(2)),
    financialCostPaid: Number(financialCostPaid.toFixed(2)),
    paidInstallmentsCount,
    partialInstallmentsCount,
    overdueInstallmentsCount,
    totalInstallments: installments.length,
    nextInstallment,
    originalEndDate,
    installments,
    simulation
  };
}

/**
 * Calcula todos los KPIs, flujo de caja vs utilidad real, estadísticas y proyecciones.
 */
export function computeFinancialOverview(incomes = [], expenses = [], loanPayments = [], settings = DEFAULT_SETTINGS) {
  const now = getBogotaNow();
  const todayStr = now.dateStr;
  const currentMonthPrefix = `${now.year}-${String(now.month).padStart(2, '0')}`;
  const currentYearPrefix = `${now.year}-`;

  // Garantizar máximo 1 registro por fecha (conservando la última modificación)
  const incomeByDateMap = new Map();
  for (const r of incomes) {
    if (!r || !r.date) continue;
    const prev = incomeByDateMap.get(r.date);
    if (!prev || new Date(r.updated_at || r.created_at || 0).getTime() >= new Date(prev.updated_at || prev.created_at || 0).getTime()) {
      incomeByDateMap.set(r.date, r);
    }
  }
  const activeIncomes = Array.from(incomeByDateMap.values()).filter((r) => !r.deleted);
  const activeExpenses = expenses.filter((r) => !r.deleted);
  const activeLoanPayments = loanPayments.filter((r) => !r.deleted);

  const loan = computeLoanState(activeLoanPayments, settings, todayStr);

  // Totales de ingresos
  const totalGrossIncome = activeIncomes.reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentMonthIncome = activeIncomes
    .filter((r) => r.date.startsWith(currentMonthPrefix))
    .reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentYearIncome = activeIncomes
    .filter((r) => r.date.startsWith(currentYearPrefix))
    .reduce((s, r) => s + Number(r.amount || 0), 0);
  const todayIncome = activeIncomes
    .filter((r) => r.date === todayStr)
    .reduce((s, r) => s + Number(r.amount || 0), 0);

  // Últimos 7 días (semana reciente)
  const todayDate = new Date(now.year, now.month - 1, now.day);
  const weekStartDate = new Date(todayDate);
  weekStartDate.setDate(weekStartDate.getDate() - 6);
  const weekStartStr = formatDateStr(
    weekStartDate.getFullYear(),
    weekStartDate.getMonth() + 1,
    weekStartDate.getDate()
  );
  const weeklyIncome = activeIncomes
    .filter((r) => r.date >= weekStartStr && r.date <= todayStr)
    .reduce((s, r) => s + Number(r.amount || 0), 0);

  // Promedio diario (solo sobre días trabajados con monto > 0)
  const workedDays = activeIncomes.filter((r) => r.worked && Number(r.amount) > 0);
  const avgDailyIncome = workedDays.length > 0 ? totalGrossIncome / workedDays.length : 0;

  // Ingresos agrupados por mes (YYYY-MM)
  const monthlyMap = new Map();
  for (const r of activeIncomes) {
    const ym = r.date.slice(0, 7);
    monthlyMap.set(ym, (monthlyMap.get(ym) || 0) + Number(r.amount || 0));
  }
  const activeMonthsCount = monthlyMap.size;
  const avgMonthlyIncome = activeMonthsCount > 0 ? totalGrossIncome / activeMonthsCount : 0;

  // Gastos operativos (separando los que descuentan del periodo vs. inversión inicial/sin descuento)
  const deductedExpenses = activeExpenses.filter((e) => isExpenseDeducted(e));
  const nonDeductedExpenses = activeExpenses.filter((e) => !isExpenseDeducted(e));

  const totalExpenses = deductedExpenses.reduce((s, r) => s + Number(r.amount || 0), 0);
  const nonDeductedExpensesTotal = nonDeductedExpenses.reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentMonthExpenses = deductedExpenses
    .filter((r) => r.date.startsWith(currentMonthPrefix))
    .reduce((s, r) => s + Number(r.amount || 0), 0);

  const expensesByCategory = {};
  for (const e of deductedExpenses) {
    expensesByCategory[e.category] = (expensesByCategory[e.category] || 0) + Number(e.amount || 0);
  }

  // Último mantenimiento (Aceite, Transmisión o Mantenimiento, incluso si fue con inversión inicial)
  const maintRegex = /aceite|transmisi|mantenimiento/i;
  const maintenanceRecords = activeExpenses
    .filter((e) =>
      e.category === 'Aceite' ||
      e.category === 'Transmisión' ||
      e.category === 'Mantenimiento' ||
      maintRegex.test(cleanExpenseDescription(e.description))
    )
    .sort((a, b) => {
      const d = (b.date || '').localeCompare(a.date || '');
      if (d !== 0) return d;
      return (b.created_at || '').localeCompare(a.created_at || '');
    });
  const lastMaintenance = maintenanceRecords[0] || null;

  // Flujo de caja vs. Utilidad real del negocio
  // Flujo de caja (Dinero disponible) = Ingresos - Gastos operativos - Todos los pagos a Rappi (cuotas + abonos)
  const availableCash = totalGrossIncome - totalExpenses - loan.totalPaidToRappi;

  // Utilidad neta real = Ingresos - Gastos operativos - Costo financiero del préstamo (intereses + seguro + comisión)
  // (El capital amortizado reduce deuda, no es pérdida operativa)
  const netBusinessProfit = totalGrossIncome - totalExpenses - loan.financialCostPaid;

  // --- PROYECCIONES BASADAS EN EL CALENDARIO CONFIGURADO ---
  const projections = computeProjections(activeIncomes, loan, settings, now);

  // Series para gráficos
  const charts = buildChartSeries(activeIncomes, activeLoanPayments, now);

  // Periodos de cierre por pago de cuota (reinicia ingresos del periodo tras cada cuota)
  const periods = computeBillingPeriods(activeIncomes, deductedExpenses, activeLoanPayments);

    // Últimos movimientos unificados
  const recentMovements = buildUnifiedHistory(activeIncomes, activeExpenses, activeLoanPayments).slice(0, 8);

  return {
    now,
    totalGrossIncome,
    currentMonthIncome,
    currentYearIncome,
    weeklyIncome,
    todayIncome,
    workedDaysCount: workedDays.length,
    avgDailyIncome,
    avgMonthlyIncome,
    totalExpenses,
    nonDeductedExpensesTotal,
    lastMaintenance,
    currentMonthExpenses,
    expensesByCategory,
    availableCash,
    netBusinessProfit,
    loan,
    periods,
    projections,
    charts,
    recentMovements
  };
}

/**
 * Calcula proyecciones realistas contando exactamente los días laborales configurados
 * en cada mes (incluyendo regla especial de diciembre).
 */
function computeProjections(activeIncomes, loan, settings, now) {
  const currentMonthPrefix = `${now.year}-${String(now.month).padStart(2, '0')}`;
  const recordedDatesThisMonth = new Set(
    activeIncomes.filter((r) => r.date.startsWith(currentMonthPrefix)).map((r) => r.date)
  );
  const recordedIncomeThisMonth = activeIncomes
    .filter((r) => r.date.startsWith(currentMonthPrefix))
    .reduce((s, r) => s + Number(r.amount || 0), 0);

  // Contar días laborales restantes de este mes (desde hoy si no registrado hasta fin de mes)
  const daysInMonth = new Date(now.year, now.month, 0).getDate();
  let remainingWorkDaysThisMonth = 0;
  let expectedRemainingThisMonth = 0;

  for (let d = now.day; d <= daysInMonth; d++) {
    const ds = formatDateStr(now.year, now.month, d);
    if (recordedDatesThisMonth.has(ds)) continue;
    if (isScheduledWorkDay(ds, settings)) {
      remainingWorkDaysThisMonth++;
      expectedRemainingThisMonth += getExpectedDailyRate(ds, settings);
    }
  }

  const projectedThisMonthIncome = recordedIncomeThisMonth + expectedRemainingThisMonth;
  const nextQuotaAmount = loan.nextInstallment ? loan.nextInstallment.remainingAmount : 0;
  const projectedLeftAfterQuota = projectedThisMonthIncome - nextQuotaAmount;

  // Proyección 12 meses y 36 meses contando días reales de cada mes a partir del mes actual
  const estimateMonthsRange = (monthCount) => {
    let total = 0;
    let totalWorkDays = 0;
    for (let i = 0; i < monthCount; i++) {
      const mTotal = (now.year * 12 + (now.month - 1)) + i;
      const y = Math.floor(mTotal / 12);
      const m = (mTotal % 12) + 1;
      const dim = new Date(y, m, 0).getDate();
      for (let d = 1; d <= dim; d++) {
        const ds = formatDateStr(y, m, d);
        if (isScheduledWorkDay(ds, settings)) {
          totalWorkDays++;
          total += getExpectedDailyRate(ds, settings);
        }
      }
    }
    return { total, totalWorkDays };
  };

  const year1 = estimateMonthsRange(12);
  const months36 = estimateMonthsRange(36);

  return {
    projectedThisMonthIncome,
    remainingWorkDaysThisMonth,
    projectedLeftAfterQuota,
    nextQuotaAmount,
    estimatedLoanEndDate: loan.simulation.hasExtraCapital
      ? loan.simulation.estimatedEndDate
      : loan.originalEndDate,
    isLoanEndSimulated: loan.simulation.isSimulated,
    year1ProjectedIncome: year1.total,
    year1WorkDays: year1.totalWorkDays,
    months36ProjectedIncome: months36.total,
    months36WorkDays: months36.totalWorkDays
  };
}

function buildChartSeries(activeIncomes, activeLoanPayments, now) {
  // 1. Ingresos diarios del mes actual
  const daysInMonth = new Date(now.year, now.month, 0).getDate();
  const dailyMap = new Map();
  const prefix = `${now.year}-${String(now.month).padStart(2, '0')}`;
  for (const r of activeIncomes) {
    if (r.date.startsWith(prefix)) {
      dailyMap.set(r.date, Number(r.amount || 0));
    }
  }
  const dailyLabels = [];
  const dailyValues = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = formatDateStr(now.year, now.month, d);
    dailyLabels.push(String(d));
    dailyValues.push(dailyMap.get(ds) || 0);
  }

  // 2. Ingresos mensuales y comparación Ingresos vs Cuotas (últimos 6 meses)
  const monthLabels = [];
  const monthlyIncomeValues = [];
  const monthlyLoanValues = [];

  for (let offset = 5; offset >= 0; offset--) {
    const mTotal = (now.year * 12 + (now.month - 1)) - offset;
    const y = Math.floor(mTotal / 12);
    const m = (mTotal % 12) + 1;
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    const shortNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    monthLabels.push(`${shortNames[m - 1]} ${String(y).slice(2)}`);

    const inc = activeIncomes
      .filter((r) => r.date.startsWith(ym))
      .reduce((s, r) => s + Number(r.amount || 0), 0);
    const loanPaid = activeLoanPayments
      .filter((p) => (p.payment_date || '').startsWith(ym))
      .reduce((s, p) => s + Number(p.amount_paid || 0), 0);

    monthlyIncomeValues.push(inc);
    monthlyLoanValues.push(loanPaid);
  }

  return {
    dailyLabels,
    dailyValues,
    monthLabels,
    monthlyIncomeValues,
    monthlyLoanValues
  };
}

/**
 * Construye el historial unificado de todos los movimientos (incluyendo correcciones).
 */
export function buildUnifiedHistory(incomes = [], expenses = [], loanPayments = []) {
  const items = [];

  for (const r of incomes) {
    if (r.deleted) continue;
    items.push({
      id: r.id,
      type: 'income',
      typeLabel: 'Ingreso',
      date: r.date,
      category: r.worked ? 'Alquiler diario' : 'Día sin trabajar',
      amount: Number(r.amount || 0),
      sign: '+',
      description: r.note || (r.worked ? 'Pago del conductor' : 'Vehículo sin operación'),
      created_at: r.created_at,
      updated_at: r.updated_at,
      raw: r
    });

    if (Array.isArray(r.edit_history)) {
      for (const ed of r.edit_history) {
        items.push({
          id: `${r.id}_edit_${ed.edited_at}`,
          type: 'correction',
          typeLabel: 'Corrección',
          date: r.date,
          category: 'Edición de ingreso',
          amount: Number(ed.new_amount || 0),
          sign: '~',
          description: `Cambio de ${ed.previous_amount} a ${ed.new_amount}${ed.reason ? ` (${ed.reason})` : ''}`,
          created_at: ed.edited_at,
          updated_at: ed.edited_at,
          raw: ed
        });
      }
    }
  }

  for (const e of expenses) {
    if (e.deleted) continue;
    items.push({
      id: e.id,
      type: 'expense',
      typeLabel: isExpenseDeducted(e) ? 'Gasto' : 'Gasto (sin descuento)',
      date: e.date,
      category: e.category,
      amount: Number(e.amount || 0),
      sign: isExpenseDeducted(e) ? '-' : '~',
      description: cleanExpenseDescription(e.description) || e.category,
      created_at: e.created_at,
      updated_at: e.updated_at,
      raw: e
    });
  }

  for (const p of loanPayments) {
    if (p.deleted) continue;
    const isExtra = p.payment_type === 'extra_capital';
    items.push({
      id: p.id,
      type: isExtra ? 'extra_capital' : 'loan_payment',
      typeLabel: isExtra ? 'Abono a capital' : `Cuota #${p.installment_number}`,
      date: p.payment_date,
      category: isExtra ? 'Préstamo Rappi (Capital)' : 'Préstamo Rappi',
      amount: Number(p.amount_paid || 0),
      sign: '-',
      description:
        p.note ||
        (isExtra
          ? 'Abono extraordinario a capital'
          : p.excess_amount > 0
            ? `Cuota #${p.installment_number} + excedente (${p.excess_application})`
            : `Pago cuota #${p.installment_number}`),
      created_at: p.created_at,
      updated_at: p.updated_at,
      raw: p
    });
  }

  items.sort((a, b) => {
    const d = (b.date || '').localeCompare(a.date || '');
    if (d !== 0) return d;
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });

  return items;
}

/**
 * Calcula los periodos cerrados por cada pago de cuota del préstamo Rappi
 * y el periodo actual abierto (que se reinicia en $0 tras cada pago de cuota).
 */
export function computeBillingPeriods(activeIncomes = [], activeExpenses = [], activeLoanPayments = []) {
  const installmentPays = activeLoanPayments
    .filter((p) => p.payment_type === 'installment')
    .sort((a, b) => {
      const d = (a.payment_date || '').localeCompare(b.payment_date || '');
      if (d !== 0) return d;
      return (a.created_at || '').localeCompare(b.created_at || '');
    });

  const sortedIncomes = [...activeIncomes].sort((a, b) => {
    const d = (a.date || '').localeCompare(b.date || '');
    if (d !== 0) return d;
    return (a.created_at || '').localeCompare(b.created_at || '');
  });

  const sortedExpenses = [...activeExpenses].sort((a, b) => {
    const d = (a.date || '').localeCompare(b.date || '');
    if (d !== 0) return d;
    return (a.created_at || '').localeCompare(b.created_at || '');
  });

  // Un registro pertenece a un cierre si ocurrió antes de la fecha del pago,
  // o en la misma fecha antes o igual a la hora de registro del pago.
  const isAtOrBeforeBoundary = (recDate, recCreatedAt, boundDate, boundCreatedAt) => {
    if (recDate < boundDate) return true;
    if (recDate > boundDate) return false;
    return (recCreatedAt || '') <= (boundCreatedAt || '9999');
  };

  let remainingIncomes = [...sortedIncomes];
  let remainingExpenses = [...sortedExpenses];
  const closedPeriods = [];

  for (let idx = 0; idx < installmentPays.length; idx++) {
    const pay = installmentPays[idx];
    const boundDate = pay.payment_date;
    const boundCreatedAt = pay.created_at || '9999';

    const pIncomes = [];
    const nextIncomes = [];
    for (const inc of remainingIncomes) {
      if (isAtOrBeforeBoundary(inc.date, inc.created_at, boundDate, boundCreatedAt)) {
        pIncomes.push(inc);
      } else {
        nextIncomes.push(inc);
      }
    }
    remainingIncomes = nextIncomes;

    const pExpenses = [];
    const nextExpenses = [];
    for (const exp of remainingExpenses) {
      if (isAtOrBeforeBoundary(exp.date, exp.created_at, boundDate, boundCreatedAt)) {
        pExpenses.push(exp);
      } else {
        nextExpenses.push(exp);
      }
    }
    remainingExpenses = nextExpenses;

    const totalIncome = pIncomes.reduce((s, r) => s + Number(r.amount || 0), 0);
    const totalExpenses = pExpenses.reduce((s, r) => s + Number(r.amount || 0), 0);
    const quotaPaid = Number(pay.amount_paid || 0);
    const netResult = Number((totalIncome - quotaPaid - totalExpenses).toFixed(2));
    const startDate = pIncomes.length > 0
      ? pIncomes[0].date
      : (pExpenses.length > 0 ? pExpenses[0].date : boundDate);

    closedPeriods.push({
      periodNumber: idx + 1,
      paymentId: pay.id,
      installmentNumber: pay.installment_number,
      startDate,
      endDate: boundDate,
      closedAt: pay.created_at,
      workedDays: pIncomes.filter((r) => r.worked && Number(r.amount) > 0).length,
      totalIncome: Number(totalIncome.toFixed(2)),
      quotaPaid: Number(quotaPaid.toFixed(2)),
      totalExpenses: Number(totalExpenses.toFixed(2)),
      netResult
    });
  }

  const currentIncome = remainingIncomes.reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentExpenses = remainingExpenses.reduce((s, r) => s + Number(r.amount || 0), 0);
  const currentStartDate = remainingIncomes.length > 0
    ? remainingIncomes[0].date
    : (closedPeriods.length > 0 ? closedPeriods[closedPeriods.length - 1].endDate : null);

  return {
    closedPeriods: closedPeriods.reverse(), // Más reciente primero para la UI
    currentPeriod: {
      periodNumber: closedPeriods.length + 1,
      startDate: currentStartDate,
      workedDays: remainingIncomes.filter((r) => r.worked && Number(r.amount) > 0).length,
      totalIncome: Number(currentIncome.toFixed(2)),
      totalExpenses: Number(currentExpenses.toFixed(2))
    }
  };
}
