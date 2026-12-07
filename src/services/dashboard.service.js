/* eslint-disable no-plusplus */
/* eslint-disable eqeqeq */
/* eslint-disable no-nested-ternary */
/* eslint-disable no-unneeded-ternary */
/* eslint-disable no-console */
/* eslint-disable no-use-before-define */
// const httpStatus = require('http-status');
// const ApiError = require('../utils/ApiError');
// const { paginate, sortItems } = require('../utils/extras');
const { Order } = require('../models')

/**
 * Get Orders
 * @param {object} body
 * @returns {String}
 */
const getOrders = async (filter) => {
    let result = {};
    if(!filter.orderType){
        const status = filter.status === 'processing'
        ? {status: {$nin: ['completed','canceled']}}
        : {...filter}
        const totalOrders = filter.status 
        ? await Order.countDocuments(status)
        : await Order.countDocuments()
        result = {
            total: totalOrders
        }
    }

    if(filter.timeFrame && filter.orderType){
        if(filter.timeFrame.toLowerCase() === 'monthly'){
            // Only the counts are used, so count in the database instead of
            // loading every order of both months into memory.
            const [lastMonthCount, thisMonthCount] = await Promise.all([
                countOrdersBy('lastMonth', filter.orderType, filter.status),
                countOrdersBy('thisMonth', filter.orderType, filter.status),
            ]);
            const stats = ((lastMonthCount - thisMonthCount) / lastMonthCount) * 100;
    
            result = {
                total: thisMonthCount,
                stats: stats == 'Infinity' || stats == '-Infinity' || !stats ? 0 : stats
            }
        }else{
            const [lastWeekCount, thisWeekCount] = await Promise.all([
                countOrdersBy('lastWeek', filter.orderType, filter.status),
                countOrdersBy('thisWeek', filter.orderType, filter.status),
            ]);
            const stats = ((lastWeekCount - thisWeekCount) / lastWeekCount) * 100
    
            result = {
                total: thisWeekCount,
                stats: stats == 'Infinity' || stats == '-Infinity' || !stats ? 0 : stats
            }
        }
    }
   return result;    
};

const countOrdersBy = async (timeFrame,orderType,status) => {
    let startDate = new Date();
    let stopDate = new Date();

    if(timeFrame === 'lastMonth'){
        startDate.setDate(1);
        startDate.setMonth(startDate.getMonth() - 1); // first day of previous month
        stopDate.setDate(0); // last day of previous month
    }
    else if(timeFrame === 'thisMonth'){
        startDate = new Date(startDate.getFullYear(), startDate.getMonth(), 1) // first day of this month
    }
    else if(timeFrame === 'lastWeek'){
        // Sunday - Sunday
        // let startDate = new Date();
        // let stopDate = new Date();
        // startDate = new Date(new Date().getTime() - 60 * 60 * 24 * 3 * 1000)
        // stopDate = new Date(startDate);
        // const day = startDate.getDay()
        // const diffToMonday = startDate.getDate() - day + (day === 0 ? -7 : 1)
        // startDate.setDate(diffToMonday)
        // stopDate.setDate(diffToMonday + 7);

        startDate = new Date(new Date().getTime() - 60 * 60 * 24 * 7 * 1000)
        stopDate = new Date(startDate);
        const day = startDate.getDay()
        const diffToMonday = startDate.getDate() - day + (day === 0 ? -6 : 1)
        startDate.setDate(diffToMonday); // Mon of a week ago
        stopDate.setDate(diffToMonday + 6); // Sun of a week ago
    } 
    else if(timeFrame === 'thisWeek'){
        const date = new Date(new Date().getTime() - 60 * 60 * 24 * 7 * 1000)
        startDate = new Date(date);
        const day = date.getDay()
        const diffToMonday = date.getDate() - day + (day === 0 ? - 6 : 1)
        startDate.setDate(diffToMonday + 6); // Sun of a week ago
    }

    return status
    ? Order.countDocuments({orderType, status, created_at:{$gte: startDate, $lte: stopDate}})
    : Order.countDocuments({orderType, created_at:{$gte: startDate, $lte: stopDate}});
}

// One aggregation instead of loading every completed order five times over.
// orderCost is stored as a string; values that aren't numbers count as 0.
const INCOME_FIELDS = {
    package: 'sendAPackageTotalCost',
    buyForMe: 'buyForMeTotalCost',
    haulage: 'haulageTotalCost',
    bookARide: 'bookARideTotalCost',
};
const totalIncome = async() =>{
    const rows = await Order.aggregate([
        { $match: { status: 'completed' } },
        { $group: { _id: '$orderType', total: { $sum: { $convert: { input: '$orderCost', to: 'double', onError: 0, onNull: 0 } } } } },
    ]);
    const result = { totalCost: 0, sendAPackageTotalCost: 0, buyForMeTotalCost: 0, haulageTotalCost: 0, bookARideTotalCost: 0 };
    rows.forEach((r) => {
        result.totalCost += r.total;
        if (INCOME_FIELDS[r._id]) result[INCOME_FIELDS[r._id]] = r.total;
    });
    return result;
}

const getCharts = async(filter) =>{
    const { timeFrame } = filter;
    const startDate = new Date(new Date().getFullYear(), 0, 1);
    let pipeline = [];
    if(timeFrame.toLowerCase() === "weekly"){
        pipeline = [
            {
                $match: {
                    created_at: {$gt: startDate},
                }
            },
            {
                $group: {
                    _id: {$week: '$created_at'},
                    totalOrders: {$sum: 1}
                }
            },
            {$sort: {_id: 1}}
        ];
    }else{
        pipeline = [
            {
                $match: {
                    created_at: {$gt: startDate},
                }
            },
            {
                $group: {
                    _id: {$month: '$created_at'},
                    totalOrders: {$sum: 1}
                }
            },
            {$sort: {_id: 1}}
        ];
    }
    const chartData = await Order.aggregate(pipeline)
    const months = [1,2,3,4,5,6,7,8,9,10,11,12]
    const weeks = populateWeeks();

    const allChartData = timeFrame.toLowerCase() === "monthly"
    ? months.map((month) =>{
        if(!(chartData.find(chart=> chart._id === month))){
            return {
                _id: month,
                totalOrders: 0
            }
        }
        return chartData.find(chart=> chart._id === month);
    })
    : weeks.map((week) =>{
        if(!(chartData.find(chart=> chart._id === week))){
            return {
                _id: week,
                totalOrders: 0
            }
        }
        return chartData.find(chart=> chart._id === week);
    })
    return Promise.all(allChartData).then(docs => docs);
}

const populateWeeks = () =>{
    const weeks = [];
    for (let i = 1; i <= 56; i++) {
        weeks.push(i)
    }
    return weeks;
}

module.exports = {
    getOrders,
    getCharts,
    totalIncome,
};
